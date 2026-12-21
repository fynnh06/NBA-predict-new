const STATYX_BASE = "https://api.statyx.io/v1";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "no-store"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" }
  });
}

function getRows(body) {
  if (Array.isArray(body)) return body;
  if (Array.isArray(body?.data)) return body.data;
  return [];
}

async function statyxFetch(path, key) {
  const response = await fetch(`${STATYX_BASE}${path}`, {
    headers: { "Accept": "application/json", "x-api-key": key }
  });
  const raw = await response.text();
  let body;
  try { body = raw ? JSON.parse(raw) : {}; }
  catch { body = { message: raw.slice(0, 500) }; }
  return { ok: response.ok, status: response.status, body };
}

async function runStatyxTest(env) {
  if (!env.STATYX_API_KEY) {
    return json({ ok: false, error: "Cloudflare Secret STATYX_API_KEY fehlt." }, 503);
  }

  // Four read-only requests, well below the documented 30 requests/minute free limit.
  const endpoints = [
    ["schedule", "/nba/schedule?limit=20"],
    ["players", "/nba/players?limit=5"],
    ["injuries", "/nba/injuries"],
    ["standings", "/nba/standings"]
  ];
  const results = await Promise.all(endpoints.map(async ([name, path]) => {
    try {
      const result = await statyxFetch(path, env.STATYX_API_KEY);
      return [name, {
        ok: result.ok,
        status: result.status,
        rowCount: getRows(result.body).length,
        topLevelKeys: Object.keys(result.body || {}).slice(0, 15),
        sample: getRows(result.body).slice(0, 2),
        error: result.body?.error || result.body?.message || null
      }];
    } catch (error) {
      return [name, { ok: false, status: null, rowCount: 0, error: String(error.message || error) }];
    }
  }));

  const checks = Object.fromEntries(results);
  const allOk = Object.values(checks).every(item => item.ok);
  return json({
    source: "Statyx",
    ok: allOk,
    checkedAt: new Date().toISOString(),
    note: "Diagnosetest: Es werden nur Status, Feldnamen und maximal zwei Beispieldatensätze pro Endpunkt angezeigt. Der API-Key wird niemals ausgegeben.",
    endpoints: checks
  }, 200);
}

function normalizeGame(game, index) {
  const home = game.home_team || game.home || {};
  const away = game.away_team || game.away || {};
  const homeName = typeof home === "string" ? home : (home.name || home.full_name || home.display_name || "");
  const awayName = typeof away === "string" ? away : (away.name || away.full_name || away.display_name || "");
  const homeCode = typeof home === "object" ? (home.abbreviation || home.abbr || "") : "";
  const awayCode = typeof away === "object" ? (away.abbreviation || away.abbr || "") : "";
  if (!homeName || !awayName) return null;
  const scores = game.score || game.scores || {};
  return {
    gameId: String(game.game_id || game.id || game.event_id || index),
    home: homeCode,
    away: awayCode,
    homeName,
    awayName,
    gameTimeUTC: game.date || game.start_time || game.scheduled_at || null,
    gameStatusText: String(game.status || game.game_status || "Status nicht angegeben"),
    score: {
      home: scores.home ?? game.home_score ?? null,
      away: scores.away ?? game.away_score ?? null
    },
    homeWinProbability: null,
    awayWinProbability: null,
    predictionAvailable: false,
    predictionSource: "Noch keine belastbare Modellprognose verfügbar",
    out: [], watch: [], match: [], players: [], playerProjectionsAvailable: false
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (url.pathname === "/api/health") {
      return json({ ok: true, statyxKeyConfigured: Boolean(env.STATYX_API_KEY), service: "NBA Predict", dataSource: "Statyx" });
    }
    if (url.pathname === "/api/statyx-test") {
      if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
      return runStatyxTest(env);
    }
    if (url.pathname === "/api/nba-data") {
      if (!env.STATYX_API_KEY) return json({ error: "Cloudflare Secret STATYX_API_KEY fehlt.", games: [] }, 503);
      const result = await statyxFetch("/nba/schedule?limit=100", env.STATYX_API_KEY);
      if (!result.ok) return json({ error: "Statyx schedule request failed", upstreamStatus: result.status, details: result.body?.error || result.body?.message || null, games: [], source: "Statyx" }, 502);
      const rows = getRows(result.body);
      const games = rows.map(normalizeGame).filter(Boolean);
      return json({ source: "Statyx", updatedAt: new Date().toISOString(), games, injuries: [], diagnostics: { scheduleRowsReceived: rows.length, gamesNormalized: games.length, scheduleTopLevelKeys: Object.keys(result.body || {}) }, note: "Spielplan geladen. Nicht verfügbare Prognosewerte bleiben leer." });
    }
    return env.ASSETS.fetch(request);
  }
};
