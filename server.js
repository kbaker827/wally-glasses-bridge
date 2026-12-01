// Wally Glasses Bridge — Phase 2 relay between the glasses web app and live answers.
//
// The glasses web app asks one of a fixed set of question IDs (chosen with
// the D-pad — web apps on the glasses have no mic or keyboard) and renders
// the returned { "answer": "..." } on the lens.
//
// Endpoints:
//   GET  /ask?q=<id>                  -> { "answer": "..." }
//   POST /ask  { "prompt_id": "<id>" } -> { "answer": "..." }   (v1 app contract)
//   GET  /health                      -> { "ok": true, "mode": ..., "llm": bool }
//
// Question routing:
//   status  -> answered locally: current time + bridge mode (always live)
//   today   -> answered locally: date/time + weather from Open-Meteo
//              (keyless public API) for WALLY_LAT/WALLY_LON (default: home,
//              Pink Hill, NC)
//   urgent, canes, watches -> askWally(): an LLM call when
//              WALLY_LLM_API_KEY is set; otherwise a clearly-labeled demo
//              answer, so the relay still runs with zero config.
//
// Config (environment variables):
//   PORT              listen port                     (default 8787)
//   WALLY_KEY         optional shared secret; when set, requests must send
//                     it as the X-Wally-Key header. Set before public use.
//   WALLY_LLM_API_KEY Anthropic API key for live LLM answers (optional)
//   WALLY_LLM_MODEL   model id                        (default claude-haiku-4-5)
//   WALLY_TZ          timezone for time/weather       (default America/New_York)
//   WALLY_LAT/WALLY_LON  weather location             (default Pink Hill, NC)
//   WALLY_PLACE       place name used in answers      (default "Pink Hill")
//
// Run:  node server.js        (Node 18+, no dependencies)
// The glasses load the app from a public HTTPS URL, so this bridge must
// also be reachable over public HTTPS — see PHASE2.md for deploy options.

const http = require("http");

const PORT = process.env.PORT || 8787;
const KEY = process.env.WALLY_KEY || ""; // set this before public exposure
const FEED_KEY = process.env.WALLY_FEED_KEY || ""; // protects POST /feed only; never used by the glasses page
const LLM_KEY = process.env.WALLY_LLM_API_KEY || "";
const LLM_MODEL = process.env.WALLY_LLM_MODEL || "claude-haiku-4-5";
const TZ = process.env.WALLY_TZ || "America/New_York";
const LAT = process.env.WALLY_LAT || "34.8519";
const LON = process.env.WALLY_LON || "-77.7469";
const PLACE = process.env.WALLY_PLACE || "Pink Hill";

const STARTED = Date.now();
const MAX_ANSWER_CHARS = 480; // lens fits ~5 lines/page; keep answers to ~2 pages max

const QUESTIONS = {
  urgent: "Anything urgent for Kyle right now — mail, alerts, or anything waiting on him?",
  today: "What's on Kyle's plate today?",
  deliveries: "What packages are arriving for Kyle today, or are out for delivery?",
  canes: "Carolina Hurricanes — latest score, or the game on now.",
  printers: "What are Kyle's 3D printers doing right now — printing, progress, or idle?",
  watches: "Any restock or watch hits for Kyle — Transformers figures or other tracked items back in stock at retail?",
  deals: "Any notable price drops or deals on Kyle's wish list right now?",
  payday: "When is Kyle's next payday, and what is planned against his $250 hobby budget?",
  status: "Bridge status — is Wally reachable from the glasses?"
};

const DEMO_ANSWERS = {
  urgent: "Demo answer: the bridge has no live mail or alert feed yet, so this is not a real check. Once the bridge is wired to Kyle's live data, the single most urgent thing appears here.",
  canes: "Demo answer: no live score feed is wired to the bridge yet, so this is not a real result. A live score source is the next wiring step for this question.",
  watches: "Demo answer: Kyle's standing watches are not checked from the bridge yet, so this is not a real check. When wired, only real hits at retail appear here.",
  deliveries: "No delivery feed has reached the bridge yet, so this isn't a real check. When the feed is live, today's arrivals appear here.",
  printers: "No printer feed has reached the bridge yet, so this isn't a real check. When the feed is live, print status appears here.",
  deals: "No deals feed has reached the bridge yet, so this isn't a real check. When the feed is live, the best current wish-list drops appear here.",
  payday: "No payday feed has reached the bridge yet, so this isn't a real check. When the feed is live, the next payday and its plan appear here."
};

function clamp(text) {
  text = String(text || "").replace(/\s+/g, " ").trim();
  if (text.length <= MAX_ANSWER_CHARS) return text;
  const cut = text.slice(0, MAX_ANSWER_CHARS);
  const lastStop = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  return (lastStop > 120 ? cut.slice(0, lastStop + 1) : cut.trim()) + "";
}

function nowParts() {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ, weekday: "long", month: "long", day: "numeric", year: "numeric",
    hour: "numeric", minute: "2-digit", hour12: true
  });
  return fmt.format(new Date()); // e.g. "Tuesday, December 1, 2026 at 1:05 PM"
}

/* ---------------- Weather (Open-Meteo, keyless) ---------------- */

const WMO = {
  0: "clear", 1: "mostly clear", 2: "partly cloudy", 3: "overcast",
  45: "foggy", 48: "foggy", 51: "light drizzle", 53: "drizzle", 55: "drizzle",
  56: "freezing drizzle", 57: "freezing drizzle",
  61: "light rain", 63: "rain", 65: "heavy rain", 66: "freezing rain", 67: "freezing rain",
  71: "light snow", 73: "snow", 75: "heavy snow", 77: "snow grains",
  80: "light showers", 81: "showers", 82: "heavy showers", 85: "snow showers", 86: "snow showers",
  95: "thunderstorms", 96: "thunderstorms with hail", 99: "thunderstorms with hail"
};

let weatherCache = { at: 0, text: "" };

async function weatherText() {
  if (Date.now() - weatherCache.at < 10 * 60 * 1000 && weatherCache.text) return weatherCache.text;
  const url =
    "https://api.open-meteo.com/v1/forecast?latitude=" + LAT + "&longitude=" + LON +
    "&current=temperature_2m,weather_code&daily=temperature_2m_max,temperature_2m_min" +
    "&temperature_unit=fahrenheit&timezone=" + encodeURIComponent(TZ);
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    try {
      const r = await fetch(url, { signal: ctrl.signal });
      if (!r.ok) throw new Error("weather " + r.status);
      const j = await r.json();
      const cur = Math.round(j.current.temperature_2m);
      const cond = WMO[j.current.weather_code] || "—";
      const hi = Math.round(j.daily.temperature_2m_max[0]);
      const lo = Math.round(j.daily.temperature_2m_min[0]);
      const text = `${PLACE}: ${cur}°F and ${cond}. High ${hi}°, low ${lo}° today.`;
      weatherCache = { at: Date.now(), text };
      return text;
    } catch (e) {
      lastErr = e;
    } finally {
      clearTimeout(timer);
    }
  }
  console.error("weather: Open-Meteo failed:", lastErr && lastErr.message);
  // Fallback: National Weather Service (keyless; Open-Meteo appears to reject
  // or stall datacenter IPs, NWS is built for programmatic access).
  const text = await nwsWeatherText();
  weatherCache = { at: Date.now(), text };
  return text;
}

async function fetchJson(url, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms || 12000);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      headers: { "User-Agent": "wally-glasses-bridge (Kyle Baker)", Accept: "application/geo+json" }
    });
    if (!r.ok) throw new Error("http " + r.status + " for " + url);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

async function nwsWeatherText() {
  let lastErr;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const pts = await fetchJson(`https://api.weather.gov/points/${LAT},${LON}`);
      const fc = await fetchJson(pts.properties.forecast);
      const periods = fc.properties.periods || [];
      if (!periods.length) throw new Error("nws: no forecast periods");
      const todayStr = new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date());
      let hi = null, lo = null;
      for (const p of periods) {
        const d = new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date(p.startTime));
        if (d !== todayStr) continue;
        if (p.isDaytime) hi = hi === null ? p.temperature : Math.max(hi, p.temperature);
        else lo = lo === null ? p.temperature : Math.min(lo, p.temperature);
      }
      const p0 = periods[0];
      let text = `${PLACE}: ${Math.round(p0.temperature)}°F and ${String(p0.shortForecast || "").toLowerCase()}.`;
      if (hi !== null && lo !== null) text += ` High ${Math.round(hi)}°, low ${Math.round(lo)}° today.`;
      else if (hi !== null) text += ` High ${Math.round(hi)}° today.`;
      else if (lo !== null) text += ` Low ${Math.round(lo)}° tonight.`;
      return text;
    } catch (e) {
      lastErr = e;
    }
  }
  console.error("weather: NWS failed:", lastErr && lastErr.message);
  throw lastErr;
}

/* ---------------- Phase 3: pushed data feeds ----------------
   Muse (running on Kyle's side, with his connectors) composes short
   glasses-ready texts and POSTs them to /feed every ~30 minutes.
   The bridge only stores and serves them; no private credentials live here. */

const FEEDS = { urgent: null, today: null, watches: null, deliveries: null, payday: null, deals: null, printers: null }; // { text, at }
const FEED_MAX_AGE_MS = 3 * 60 * 60 * 1000;

function freshFeed(name) {
  const f = FEEDS[name];
  if (!f || Date.now() - f.at > FEED_MAX_AGE_MS) return null;
  return f.text;
}

/* ---------------- Phase 3: Canes via the public NHL API ---------------- */

let canesCache = { at: 0, text: "" };

async function canesAnswer() {
  if (Date.now() - canesCache.at < 5 * 60 * 1000 && canesCache.text) return canesCache.text;
  const j = await fetchJson("https://api-web.nhle.com/v1/club-schedule/CAR/week/now", 12000);
  const games = j.games || [];
  if (!games.length) throw new Error("nhl: no games in window");
  const fmtET = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true
  });
  const isCar = (t) => t && t.abbrev === "CAR";
  const describe = (g) => {
    const home = g.homeTeam || {}, away = g.awayTeam || {};
    const opp = isCar(home) ? (away.abbrev || "???") : (home.abbrev || "???");
    const vsAt = isCar(home) ? "vs" : "at";
    return { opp, vsAt, home, away };
  };
  let text = "";
  const live = games.find((g) => g.gameState === "LIVE" || g.gameState === "CRIT");
  if (live) {
    const { opp, home, away } = describe(live);
    const carScore = isCar(home) ? home.score : away.score;
    const oppScore = isCar(home) ? away.score : home.score;
    const per = live.periodDescriptor ? `, period ${live.periodDescriptor.number}` : "";
    text = `Canes ${carScore}, ${opp} ${oppScore} — game on now${per}.`;
  } else {
    const finals = games.filter((g) => g.gameState === "FINAL" || g.gameState === "OFF");
    const next = games.find((g) => g.gameState === "FUT" || g.gameState === "PRE");
    const parts = [];
    if (finals.length) {
      const g = finals[finals.length - 1];
      const { opp, home, away } = describe(g);
      const carScore = isCar(home) ? home.score : away.score;
      const oppScore = isCar(home) ? away.score : home.score;
      parts.push(`Last game: Canes ${carScore}, ${opp} ${oppScore} (${carScore > oppScore ? "win" : "loss"}).`);
    }
    if (next) {
      const { opp, vsAt } = describe(next);
      parts.push(`Next: Canes ${vsAt} ${opp}, ${fmtET.format(new Date(next.startTimeUTC))}.`);
    }
    text = parts.join(" ");
  }
  if (!text) throw new Error("nhl: nothing to say");
  canesCache = { at: Date.now(), text };
  return clamp(text);
}

/* ---------------- Live local answers ---------------- */

function statusAnswer() {
  const upMin = Math.max(1, Math.round((Date.now() - STARTED) / 60000));
  const mode = LLM_KEY
    ? "live — the language model is connected for questions that need it"
    : "partly live — time and weather are real, but no LLM key is set, so some questions still get demo answers";
  return clamp(`Bridge is up (${upMin} min). It's ${nowParts()}. Mode: ${mode}.`);
}

async function todayAnswer() {
  let text = `It's ${nowParts()}. `;
  try {
    text += await weatherText();
  } catch (e) {
    text += "Weather lookup failed just now, so no forecast with this one.";
  }
  const cal = freshFeed("today");
  text += cal ? " " + cal : " Your calendar and reminders aren't wired to the bridge yet — that's the next data feed for this question.";
  return clamp(text);
}

/* ---------------- LLM (Anthropic Messages API) ---------------- */

async function askLLM(promptId) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        "Content-Type": "application/json",
        "x-api-key": LLM_KEY,
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify({
        model: LLM_MODEL,
        max_tokens: 220,
        system:
          "You are Wally, Kyle Baker's personal assistant, answering on his Ray-Ban Display glasses. " +
          "Answer in plain text only — no markdown, no lists, no emoji. Keep it under 60 words; the lens " +
          "shows about 5 short lines per page. Be direct and concise. IMPORTANT: from this bridge you have " +
          "no access to Kyle's email, calendar, sports feeds, or product watches. If the question needs that " +
          "private live data, say plainly that you can't see it from the bridge yet — never invent scores, " +
          "emails, prices, events, or stock status.",
        messages: [{ role: "user", content: QUESTIONS[promptId] }]
      })
    });
    if (!r.ok) throw new Error("llm " + r.status);
    const j = await r.json();
    const text = (j.content || [])
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join(" ");
    if (!text.trim()) throw new Error("llm empty");
    return clamp(text);
  } finally {
    clearTimeout(timer);
  }
}

async function askWally(promptId) {
  if (promptId === "status") return statusAnswer();
  if (promptId === "today") return todayAnswer();
  if (!QUESTIONS[promptId]) return "I don't have that one yet.";
  if (promptId === "canes") {
    try {
      return await canesAnswer();
    } catch (e) {
      console.error("canes: NHL lookup failed:", e && e.message);
    }
  }
  if (["urgent", "watches", "deliveries", "payday", "deals", "printers"].includes(promptId)) {
    const feed = freshFeed(promptId);
    if (feed) return clamp(feed);
  }
  if (LLM_KEY) {
    try {
      return await askLLM(promptId);
    } catch (e) {
      return clamp((DEMO_ANSWERS[promptId] || "No answer for that one yet.") +
        " (The live model call failed, so this is the fallback.)");
    }
  }
  return clamp(DEMO_ANSWERS[promptId] || "I don't have that one yet.");
}

/* ---------------- HTTP server ---------------- */

function sendJson(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Wally-Key");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }

  const url = new URL(req.url, "http://localhost");

  if (req.method === "GET" && url.pathname === "/health") {
    const feedAge = {};
    for (const k of Object.keys(FEEDS)) {
      feedAge[k] = FEEDS[k] ? Math.round((Date.now() - FEEDS[k].at) / 60000) : null;
    }
    return sendJson(res, 200, {
      ok: true,
      mode: LLM_KEY ? "live" : "demo-fallback",
      llm: Boolean(LLM_KEY),
      feedKey: Boolean(FEED_KEY),
      feedsAgeMin: feedAge,
      time: nowParts()
    });
  }

  if (req.method === "POST" && url.pathname === "/feed") {
    if (!FEED_KEY) return sendJson(res, 503, { error: "feed key not configured" });
    if (req.headers["x-wally-feed-key"] !== FEED_KEY) {
      return sendJson(res, 401, { error: "unauthorized" });
    }
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try {
        const parsed = JSON.parse(body || "{}");
        const updated = [];
        for (const k of Object.keys(FEEDS)) {
          if (typeof parsed[k] === "string" && parsed[k].trim()) {
            FEEDS[k] = { text: parsed[k].trim().slice(0, 1000), at: Date.now() };
            updated.push(k);
          }
        }
        return sendJson(res, 200, { ok: true, updated });
      } catch (e) {
        return sendJson(res, 400, { error: "bad request" });
      }
    });
    return;
  }

  if (url.pathname === "/ask" && (req.method === "GET" || req.method === "POST")) {
    if (KEY && req.headers["x-wally-key"] !== KEY) {
      return sendJson(res, 401, { error: "unauthorized" });
    }
    let promptId = url.searchParams.get("q") || "";
    if (req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", async () => {
        try {
          const parsed = JSON.parse(body || "{}");
          promptId = parsed.prompt_id || parsed.q || promptId;
          const answer = await askWally(promptId);
          sendJson(res, 200, { answer });
        } catch (e) {
          sendJson(res, 400, { error: "bad request" });
        }
      });
      return;
    }
    try {
      const answer = await askWally(promptId);
      return sendJson(res, 200, { answer });
    } catch (e) {
      return sendJson(res, 500, { error: "bridge error" });
    }
  }

  return sendJson(res, 404, { error: "not found" });
});

server.listen(PORT, () => console.log(`Wally bridge (phase 3) listening on :${PORT} — LLM ${LLM_KEY ? "live" : "not configured (demo fallback)"}, feed key ${FEED_KEY ? "set" : "not set"}`));
