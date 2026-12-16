// Xenoglyph-Dienst (KK 16.12.2026): Koop-Räume und Freundes-Ranglisten für die Seite xenoglyph.derniesner.de.
//
// Raum (/room/CODE, WebSocket): ein Durable Object je Raumcode reicht nur weiter. Der Gastgeber-Browser rechnet das
// Spiel und schickt nach jeder Änderung den ganzen Stand (`state`), der Raum verteilt ihn an die Gäste; Gäste schicken
// Züge (`act`), der Raum gibt sie an den Gastgeber. Gespeichert wird nichts: wer neu dazukommt, löst über die
// `peers`-Nachricht einen frischen Stand beim Gastgeber aus.
//
// Rangliste (/board/GRUPPE, JSON): ein Durable Object mit SQLite je Gruppencode. Wer den Code kennt, liest und
// schreibt. Mitglieder (Beitritt mit `kind: "join"`, auch ohne Ergebnis sichtbar), Tagessignal-Ergebnisse (erster
// Eintrag je Name, Stufe und Tag zählt), Blitz-Bestwerte je Name und Stufe.
//
// Nur Aufrufe von der Seite selbst (Origin-Prüfung); das hält fremde Webseiten fern, nicht aber Skripte.
import { DurableObject } from "cloudflare:workers";

const ORIGINS = [/^https:\/\/xenoglyph\.derniesner\.de$/, /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.ts\.net:8443$/, /^http:\/\/127\.0\.0\.1:8770$/];
const MODES = ["leicht", "normal", "schwer"];
const MAX_GUESTS = 6, MAX_MSG = 16384, MAX_NAMES = 40, KEEP_DAYS = 400;

const okOrigin = o => !!o && ORIGINS.some(r => r.test(o));
const berlinDay = (offset = 0) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin" }).format(new Date(Date.now() + offset * 864e5));
const dayMinus = (iso, n) => { const [y, m, d] = iso.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d - n)).toISOString().slice(0, 10); };

export default {
  async fetch(req, env) {
    const url = new URL(req.url), origin = req.headers.get("Origin");
    if (!okOrigin(origin)) return new Response("forbidden", { status: 403 });
    const cors = { "Access-Control-Allow-Origin": origin, "Vary": "Origin" };
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { ...cors, "Access-Control-Allow-Methods": "GET, POST, DELETE",
        "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "86400" } });
    }
    let m;
    if ((m = url.pathname.match(/^\/room\/([A-Z2-9]{5})$/))) {
      if (req.headers.get("Upgrade") !== "websocket") return new Response("websocket expected", { status: 426, headers: cors });
      return env.ROOM.get(env.ROOM.idFromName(m[1])).fetch(req);
    }
    if ((m = url.pathname.match(/^\/board\/([a-z0-9-]{6,32})$/))) {
      const board = env.BOARD.get(env.BOARD.idFromName(m[1]));
      let out;
      if (req.method === "GET") out = await board.list();
      else if (req.method === "POST" || req.method === "DELETE") {
        const text = await req.text();
        if (text.length > 1024) return Response.json({ error: "zu groß" }, { status: 413, headers: cors });
        let body; try { body = JSON.parse(text); } catch { return Response.json({ error: "kein JSON" }, { status: 400, headers: cors }); }
        out = req.method === "POST" ? await board.add(body) : await board.remove(body);
      } else return new Response("method not allowed", { status: 405, headers: cors });
      return Response.json(out, { status: out.error ? 400 : 200, headers: { ...cors, "Cache-Control": "no-store" } });
    }
    return new Response("not found", { status: 404, headers: cors });
  },
};

export class Room extends DurableObject {
  async fetch(req) {
    const role = new URL(req.url).searchParams.get("role") === "host" ? "host" : "guest";
    if (role === "host") for (const old of this.ctx.getWebSockets("host")) { try { old.close(4000, "ersetzt"); } catch { /* schon zu */ } }
    else if (this.ctx.getWebSockets("guest").length >= MAX_GUESTS) return new Response("Raum voll", { status: 429 });
    const pair = new WebSocketPair(), server = pair[1];
    this.ctx.acceptWebSocket(server, [role]);
    server.serializeAttachment({ win: 0, n: 0 });
    this.peers();
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  peers(skip = null) {
    const live = this.ctx.getWebSockets().filter(w => w !== skip);
    const msg = JSON.stringify({ t: "peers", host: live.some(w => this.ctx.getTags(w)[0] === "host"),
      guests: live.filter(w => this.ctx.getTags(w)[0] === "guest").length });
    for (const w of live) { try { w.send(msg); } catch { /* geht beim nächsten Mal */ } }
  }
  async webSocketMessage(ws, msg) {
    if (typeof msg !== "string" || msg.length > MAX_MSG) { ws.close(1009, "zu groß"); return; }
    const att = ws.deserializeAttachment() || { win: 0, n: 0 }, now = Date.now();
    if (now - att.win > 10000) { att.win = now; att.n = 0; }
    if (++att.n > 200) return;   // mehr als 20 Nachrichten pro Sekunde im Schnitt: verwerfen
    ws.serializeAttachment(att);
    let d; try { d = JSON.parse(msg); } catch { return; }
    const role = this.ctx.getTags(ws)[0];
    if (role === "host" && d.t === "state") {
      for (const w of this.ctx.getWebSockets("guest")) { try { w.send(msg); } catch { /* weg */ } }
    } else if (role === "guest" && d.t === "act" && d.a && typeof d.a === "object") {
      const out = JSON.stringify({ t: "act", a: d.a });
      for (const w of this.ctx.getWebSockets("host")) { try { w.send(out); } catch { /* weg */ } }
    }
  }
  async webSocketClose(ws, code) {
    try { ws.close(code === 1005 ? 1000 : code, "tschüss"); } catch { /* schon zu */ }
    this.peers(ws);
  }
  async webSocketError(ws) { this.peers(ws); }
}

export class Board extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS tag (name TEXT, mode TEXT, day TEXT, tries INTEGER, PRIMARY KEY (name, mode, day));
                   CREATE TABLE IF NOT EXISTS blitz (name TEXT, mode TEXT, best INTEGER, day TEXT, PRIMARY KEY (name, mode));
                   CREATE TABLE IF NOT EXISTS member (name TEXT PRIMARY KEY, since TEXT);`);
  }
  static cleanName(v) {
    if (typeof v !== "string") return null;
    const s = v.normalize("NFC").replace(/[\u0000-\u001f\u007f-\u009f<>]/g, "").replace(/\s+/g, " ").trim();
    return s.length >= 1 && s.length <= 16 ? s : null;
  }
  names() { return new Set(this.sql.exec("SELECT name FROM member UNION SELECT name FROM tag UNION SELECT name FROM blitz").toArray().map(r => r.name)); }
  add(b) {
    const name = Board.cleanName(b && b.name), today = berlinDay();
    if (!name) return { error: "Name: 1 bis 16 Zeichen" };
    const names = this.names();
    if (!names.has(name) && names.size >= MAX_NAMES) return { error: "Gruppe ist voll" };
    this.sql.exec("INSERT OR IGNORE INTO member (name, since) VALUES (?, ?)", name, today);
    if (b.kind === "join") return { ok: true, board: this.list() };
    if (!MODES.includes(b.mode)) return { error: "unbekannte Stufe" };
    if (b.day !== today && b.day !== dayMinus(today, 1)) return { error: "falscher Tag" };
    const v = b.value;
    if (!Number.isInteger(v) || v < 0 || v > (b.kind === "tag" ? 8 : 300)) return { error: "unplausibler Wert" };
    if (b.kind === "tag") {
      this.sql.exec("INSERT OR IGNORE INTO tag (name, mode, day, tries) VALUES (?, ?, ?, ?)", name, b.mode, b.day, v);
    } else if (b.kind === "blitz") {
      this.sql.exec(`INSERT INTO blitz (name, mode, best, day) VALUES (?, ?, ?, ?)
                     ON CONFLICT (name, mode) DO UPDATE SET best = excluded.best, day = excluded.day WHERE excluded.best > blitz.best`,
                    name, b.mode, v, b.day);
    } else return { error: "unbekannte Art" };
    this.sql.exec("DELETE FROM tag WHERE day < ?", dayMinus(today, KEEP_DAYS));
    return { ok: true, board: this.list() };
  }
  remove(b) {
    const name = Board.cleanName(b && b.name);
    if (!name) return { error: "Name fehlt" };
    this.sql.exec("DELETE FROM tag WHERE name = ?", name);
    this.sql.exec("DELETE FROM blitz WHERE name = ?", name);
    this.sql.exec("DELETE FROM member WHERE name = ?", name);
    return { ok: true, board: this.list() };
  }
  list() {
    const today = berlinDay(), yday = dayMinus(today, 1);
    const tag = this.sql.exec("SELECT name, mode, tries FROM tag WHERE day = ? ORDER BY tries = 0, tries, name", today).toArray();
    const blitz = this.sql.exec("SELECT name, mode, best FROM blitz ORDER BY best DESC, name").toArray();
    // Serie: Tage am Stück mit mindestens einem geknackten Tagessignal, bis heute oder gestern
    const won = new Map();
    for (const r of this.sql.exec("SELECT DISTINCT name, day FROM tag WHERE tries > 0").toArray()) {
      if (!won.has(r.name)) won.set(r.name, new Set());
      won.get(r.name).add(r.day);
    }
    const streak = [];
    for (const [name, days] of won) {
      let d = days.has(today) ? today : days.has(yday) ? yday : null, n = 0;
      while (d && days.has(d)) { n++; d = dayMinus(d, 1); }
      if (n) streak.push({ name, days: n });
    }
    streak.sort((a, b) => b.days - a.days || a.name.localeCompare(b.name));
    const members = [...this.names()].sort((a, b) => a.localeCompare(b, "de"));
    return { day: today, members, tag, blitz, streak };
  }
}
