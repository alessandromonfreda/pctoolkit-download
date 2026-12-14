interface Env {
  REPORTS_DB: D1Database;
  // Notifica WhatsApp ad Alessandro tramite CallMeBot (segreti del progetto su Cloudflare, mai nel repository).
  // Se mancano, nessuna notifica: la richiesta si salva comunque.
  CALLMEBOT_PHONE?: string;
  CALLMEBOT_APIKEY?: string;
}

// Prenotazione della DIAGNOSI DEL PC GRATUITA, regalo di Natale 2026 ai Clienti (piano del 14/12/2026).
// Il modulo sta sulla pagina dei regali (https://regalicompulandia.pages.dev, altro progetto Pages): qui arriva la
// richiesta, si salva in D1 (tabella richieste_diagnosi) e parte un WhatsApp al negozio, come per i questionari.
// Un nostro tecnico richiama il Cliente: telefonata + collegamento remoto + report TK + pagina della diagnosi.
// GET con la chiave di lettura: elenco delle richieste per lo script del negozio (che le mette nel ToDo del GC).
// Autosufficiente di proposito (niente import tra funzioni): su questo PC non si possono provare in locale con wrangler;
// le copie di esitoCallMeBot e notifica devono restare identiche a quelle di page-choices.ts (test_sito.py).
const READ_KEY_HEADER = "x-pctoolkit-read-key";
const READ_KEY_SHA256 = "c3d05a46e2e54253d057d1f15bd36459a03b96fde2c70693b1839572c8157c36";
const MAX_ESITO = 200;
const MAX_BODY_BYTES = 8 * 1024;
// Fine dell'offerta: 31/01/2027 alle 23:59 ora italiana (decisione di Alessandro, 14/12/2026). Dopo, 410.
export const FINE_OFFERTA = Date.UTC(2027, 0, 31, 22, 59, 59);
// Tetto di richieste in 24 ore (tutte insieme): oltre, 429 con l'invito a telefonare. Protegge da invii in massa.
export const MAX_AL_GIORNO = 40;
// Stesso telefono entro 7 giorni: non si registra di nuovo e non si manda un altro WhatsApp.
const GIORNI_DOPPIONE = 7;
const ORIGINI = /^https:\/\/([a-z0-9-]+\.)?regalicompulandia\.pages\.dev$/;
const VALORI_PC = ["notebook", "fisso", "tutto-in-uno", "non-so"];
const VALORI_QUANDO = ["mattina", "pomeriggio", "indifferente"];

async function hasReadKey(request: Request): Promise<boolean> {
  const key = request.headers.get(READ_KEY_HEADER);
  if (!key) {
    return false;
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  const hex = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return hex === READ_KEY_SHA256;
}

function cors(request: Request): Record<string, string> {
  const origine = request.headers.get("origin") ?? "";
  return ORIGINI.test(origine)
    ? { "access-control-allow-origin": origine, "access-control-allow-methods": "POST, OPTIONS",
        "access-control-allow-headers": "content-type", "access-control-max-age": "86400", "vary": "origin" }
    : {};
}

function json(body: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", "x-robots-tag": "noindex", ...extra }
  });
}

export interface Richiesta {
  nome: string;
  telefono: string;
  email: string;
  pc: string;
  problema: string;
  quando: string;
}

const pulisci = (v: unknown, max: number) =>
  typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "";

// Controllo dei campi: restituisce la richiesta pulita o il messaggio da mostrare al Cliente.
export function controlla(b: Record<string, unknown>): Richiesta | string {
  if (b.consenso !== true) {
    return "Per prenotare serve il consenso a essere ricontattati.";
  }
  const nome = pulisci(b.nome, 80);
  if (nome.length < 2) {
    return "Scriva il Suo nome.";
  }
  // Prefisso italiano tolto (cellulari con 3, fissi con 0): «+39 333...» e «333...» sono lo stesso numero, anche per il
  // controllo dei doppioni. Prova dal vivo del 14/12/2026: «+39 000 000 0001» e «0000000001» risultavano due richieste.
  const telefono = pulisci(b.telefono, 30).replace(/[\s.\-\/()]/g, "").replace(/^(\+39|0039)(?=[03])/, "");
  if (!/^\+?\d{8,15}$/.test(telefono)) {
    return "Il numero di telefono non sembra giusto.";
  }
  const email = pulisci(b.email, 120);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return "L'indirizzo email non sembra giusto (si può anche lasciare vuoto).";
  }
  const pc = pulisci(b.pc, 20);
  if (!VALORI_PC.includes(pc)) {
    return "Scelga che tipo di computer ha.";
  }
  const quando = pulisci(b.quando, 20);
  if (!VALORI_QUANDO.includes(quando)) {
    return "Scelga quando preferisce essere chiamato.";
  }
  return { nome, telefono, email, pc, problema: pulisci(b.problema, 600), quando };
}

// Testo del WhatsApp al negozio. Finisce sempre con "Richiesta n. X": esitoCallMeBot lo usa per togliere la ripetizione.
export function testoNotificaDiagnosi(r: Richiesta, id: number, quando: number): string {
  const ora = new Date(quando).toLocaleString("it-IT", {
    timeZone: "Europe/Rome", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit"
  });
  const pc = { "notebook": "notebook", "fisso": "PC fisso", "tutto-in-uno": "tutto-in-uno", "non-so": "non sa" }[r.pc] ?? r.pc;
  const chiamare = { "mattina": "di mattina", "pomeriggio": "di pomeriggio", "indifferente": "quando capita" }[r.quando] ?? r.quando;
  return `Diagnosi PC GRATUITA prenotata (${ora})
${r.nome} · tel ${r.telefono}${r.email ? " · " + r.email : ""}
${pc}, chiamare ${chiamare}
Problema: ${r.problema || "non scritto"}
Richiesta n. ${id}`;
}

export interface EsitoNotifica {
  ok: boolean;
  esito: string;
}

// CallMeBot risponde 200 anche quando non consegna (codice non valido, limite giornaliero, numero sospeso): prima
// del 10/10/2026 l'esito si scartava, e il primo questionario vero (Cilla-AIO) e' rimasto senza WhatsApp senza
// lasciare traccia. Ora si salva il testo della risposta (senza codice di accesso ne' numero) e lo script del negozio
// lo mostra con "cliente_tk.py scelte". "ok" solo se CallMeBot dice di averlo messo in coda ("Message queued").
// CallMeBot ripete prima il messaggio ("Message to: ... Text to send: ...") e scrive l'esito solo in fondo: la prova
// dal vivo del 10/10/2026 (HTTP 208) teneva i primi 200 caratteri e l'esito restava tagliato fuori. Si toglie la
// ripetizione fino alla fine del nostro testo (che termina sempre con il codice della pagina) e, se resta troppo
// lungo, si tiene la coda.
export function esitoCallMeBot(status: number, corpo: string, segreti: string[], fineMessaggio = ""): EsitoNotifica {
  let testo = corpo.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
  for (const s of segreti.filter((x) => x.length >= 4)) {
    testo = testo.split(s).join("***").split(encodeURIComponent(s)).join("***");
  }
  const fine = fineMessaggio ? testo.lastIndexOf(fineMessaggio) : -1;
  if (fine >= 0) {
    testo = "[messaggio ripetuto] " + testo.slice(fine + fineMessaggio.length).trim();
  }
  const ok = status >= 200 && status < 300 && /queued/i.test(testo);
  const intero = `HTTP ${status}: ${testo}`;
  const taglio = `HTTP ${status}: …`;
  return { ok, esito: intero.length <= MAX_ESITO ? intero : taglio + testo.slice(-(MAX_ESITO - taglio.length)) };
}

async function notifica(env: Env, testo: string, code: string): Promise<EsitoNotifica> {
  if (!env.CALLMEBOT_PHONE || !env.CALLMEBOT_APIKEY) {
    return { ok: false, esito: "non inviata: segreti CALLMEBOT_PHONE/CALLMEBOT_APIKEY mancanti sul progetto Cloudflare" };
  }
  const url = "https://api.callmebot.com/whatsapp.php?phone=" + encodeURIComponent(env.CALLMEBOT_PHONE) +
    "&text=" + encodeURIComponent(testo) + "&apikey=" + encodeURIComponent(env.CALLMEBOT_APIKEY);
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
    return esitoCallMeBot(res.status, await res.text(), [env.CALLMEBOT_APIKEY, env.CALLMEBOT_PHONE], code);
  } catch (err) {
    // Servizio esterno non ufficiale: se non risponde si perde solo la notifica, mai le scelte del Cliente.
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, esito: `errore di rete: ${msg}`.slice(0, MAX_ESITO) };
  }
}

const SCHEMA =
  "CREATE TABLE IF NOT EXISTS richieste_diagnosi (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, " +
  "nome TEXT NOT NULL, telefono TEXT NOT NULL, email TEXT NOT NULL, pc TEXT NOT NULL, problema TEXT NOT NULL, " +
  "quando TEXT NOT NULL, notifica_ok INTEGER, notifica_esito TEXT)";

export const onRequestOptions: PagesFunction<Env> = async ({ request }) =>
  new Response(null, { status: 204, headers: cors(request) });

export const onRequestPost: PagesFunction<Env> = async ({ request, env, waitUntil }) => {
  const h = cors(request);
  const adesso = Date.now();
  if (adesso > FINE_OFFERTA) {
    return json({ error: "La prenotazione della diagnosi gratuita si è chiusa il 31/01/2027. Per assistenza ci chiami allo 080 535 2607." }, 410, h);
  }
  const text = await request.text();
  if (!text || text.length > MAX_BODY_BYTES) {
    return json({ error: "Richiesta non valida." }, 413, h);
  }
  let b: Record<string, unknown>;
  try {
    const x = JSON.parse(text);
    if (typeof x !== "object" || x === null || Array.isArray(x)) throw new Error();
    b = x;
  } catch {
    return json({ error: "Richiesta non valida." }, 400, h);
  }
  // Trappola per i robot: campo nascosto che una persona non vede e non compila. Si risponde "ok" senza salvare nulla.
  if (pulisci(b.sito, 200) !== "") {
    return json({ ok: true }, 200, h);
  }
  const r = controlla(b);
  if (typeof r === "string") {
    return json({ error: r }, 400, h);
  }
  const db = env.REPORTS_DB;
  await db.prepare(SCHEMA).run();
  const doppione = await db.prepare("SELECT id FROM richieste_diagnosi WHERE telefono = ? AND at > ?")
    .bind(r.telefono, adesso - GIORNI_DOPPIONE * 86400000).first<{ id: number }>();
  if (doppione) {
    return json({ ok: true, gia: true }, 200, h);
  }
  const oggi = await db.prepare("SELECT COUNT(*) AS n FROM richieste_diagnosi WHERE at > ?")
    .bind(adesso - 86400000).first<{ n: number }>();
  if ((oggi?.n ?? 0) >= MAX_AL_GIORNO) {
    return json({ error: "Oggi abbiamo ricevuto moltissime richieste. Ci chiami allo 080 535 2607 e La richiamiamo noi." }, 429, h);
  }
  await db.prepare("INSERT INTO richieste_diagnosi (at, nome, telefono, email, pc, problema, quando) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(adesso, r.nome, r.telefono, r.email, r.pc, r.problema, r.quando).run();
  const riga = await db.prepare("SELECT id FROM richieste_diagnosi WHERE telefono = ? AND at = ?")
    .bind(r.telefono, adesso).first<{ id: number }>();
  const id = riga?.id ?? 0;
  // In background a salvataggio fatto: il Cliente non aspetta CallMeBot e non vede mai i suoi errori.
  const invio = (async () => {
    const e = await notifica(env, testoNotificaDiagnosi(r, id, adesso), `Richiesta n. ${id}`);
    try {
      await db.prepare("UPDATE richieste_diagnosi SET notifica_ok = ?, notifica_esito = ? WHERE id = ?")
        .bind(e.ok ? 1 : 0, e.esito, id).run();
    } catch {
      // la richiesta resta salvata comunque
    }
  })();
  if (waitUntil) {
    waitUntil(invio);
  } else {
    await invio;
  }
  return json({ ok: true }, 200, h);
};

// Cancellazione di una richiesta (solo con la chiave di lettura): ?id=<n>. Serve per togliere le richieste di prova
// dopo la verifica dal vivo e per una richiesta di cancellazione dei dati da parte del Cliente.
export const onRequestDelete: PagesFunction<Env> = async ({ request, env }) => {
  if (!(await hasReadKey(request))) {
    return json({ error: "Non autorizzato" }, 401);
  }
  const id = Number(new URL(request.url).searchParams.get("id") ?? "");
  if (!Number.isInteger(id) || id <= 0) {
    return json({ error: "id non valido" }, 400);
  }
  try {
    const c = await env.REPORTS_DB.prepare("SELECT id FROM richieste_diagnosi WHERE id = ?").bind(id).first<{ id: number }>();
    if (!c) {
      return json({ error: "Richiesta non trovata" }, 404);
    }
    await env.REPORTS_DB.prepare("DELETE FROM richieste_diagnosi WHERE id = ?").bind(id).run();
    return json({ ok: true, cancellata: id }, 200);
  } catch {
    return json({ error: "Richiesta non trovata" }, 404);
  }
};

// Elenco per lo script del negozio (solo con la chiave di lettura): ?dopo=<id> per avere solo le nuove.
export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!(await hasReadKey(request))) {
    return json({ error: "Non autorizzato" }, 401);
  }
  const dopo = Number(new URL(request.url).searchParams.get("dopo") ?? "0") || 0;
  try {
    const { results } = await env.REPORTS_DB.prepare(
      "SELECT id, at, nome, telefono, email, pc, problema, quando, notifica_ok, notifica_esito FROM richieste_diagnosi WHERE id > ? ORDER BY id"
    ).bind(dopo).all();
    return json({ richieste: results }, 200);
  } catch {
    return json({ richieste: [] }, 200); // tabella non ancora creata: nessuna richiesta
  }
};
