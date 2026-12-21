const STATYX_BASE = "https://api.statyx.io/v1";
const ESPN_SCOREBOARD = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard";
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
function rows(body) {
  if (Array.isArray(body)) return body;
  for (const key of ["data", "events", "items", "results", "injuries", "games"]) {
    if (Array.isArray(body?.[key])) return body[key];
  }
  return [];
}
function teamCode(team) {
  return team?.abbreviation || team?.abbr || team?.shortName || team?.code || "";
}
function teamName(team) {
  return team?.displayName || team?.fullName || team?.name || team?.shortDisplayName || "";
}
function normalizeStatyxGame(g, i) {
  const h = g.home_team || g.home || g.teams?.home || {};
  const a = g.away_team || g.away || g.teams?.away || {};
  const homeName = typeof h === "string" ? h : teamName(h);
  const awayName = typeof a === "string" ? a : teamName(a);
  if (!homeName || !awayName) return null;
  const score = g.score || g.scores || {};
  const homeCode = typeof h === "string" ? "" : teamCode(h);
  const awayCode = typeof a === "string" ? "" : teamCode(a);
  return {
    gameId: String(g.game_id || g.id || g.event_id || `${awayCode}-${homeCode}-${g.date || i}`),
    home: homeCode, away: awayCode, homeName, awayName,
    gameTimeUTC: g.date || g.start_time || g.scheduled_at || g.game_date || null,
    gameStatusText: String(g.status || g.game_status || g.status_text || "Status nicht angegeben"),
    score: { home: score.home ?? score.home_score ?? g.home_score ?? null, away: score.away ?? score.away_score ?? g.away_score ?? null },
    homeWinProbability: null, awayWinProbability: null, predictionAvailable: false,
    predictionSource: "Noch keine belastbare Modellprognose verfügbar",
    out: [], watch: [], match: [], players: [], playerProjectionsAvailable: false
  };
}
function normalizeEspnGame(event) {
  const comp = event.competitions?.[0];
  const competitors = comp?.competitors || [];
  const home = competitors.find(x => x.homeAway === "home");
  const away = competitors.find(x => x.homeAway === "away");
  if (!home || !away) return null;
  const status = comp.status?.type?.detail || comp.status?.type?.description || "Status nicht angegeben";
  return {
    gameId: String(event.id), home: teamCode(home.team), away: teamCode(away.team),
    homeName: teamName(home.team), awayName: teamName(away.team),
    gameTimeUTC: event.date || null, gameStatusText: status,
    score: { home: home.score ?? null, away: away.score ?? null },
    homeWinProbability: null, awayWinProbability: null, predictionAvailable: false,
    predictionSource: "Noch keine belastbare Modellprognose verfügbar",
    out: [], watch: [], match: [], players: [], playerProjectionsAvailable: false
  };
}
async function fetchJson(url, headers = {}) {
  const res = await fetch(url, { headers: { Accept: "application/json", ...headers } });
  const raw = await res.text();
  let body;
  try { body = raw ? JSON.parse(raw) : {}; } catch { body = { message: raw.slice(0, 400) }; }
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${body?.message || body?.error || "Datenquelle nicht erreichbar"}`);
  return body;
}
async function statyx(path, key) {
  return fetchJson(`${STATYX_BASE}${path}`, { "x-api-key": key });
}
async function getInjuries(key) {
  try { return rows(await statyx("/nba/injuries", key)); }
  catch (e) { return { error: e.message, data: [] }; }
}
function mapInjuries(injuries) {
  if (!Array.isArray(injuries)) return {};
  const mapped = {};
  for (const item of injuries) {
    const name = item.player?.name || item.player_name || item.name;
    const status = String(item.status || item.injury_status || "").toUpperCase();
    if (name && status) mapped[name] = status;
  }
  return mapped;
}
async function handleData(env) {
  if (!env.STATYX_API_KEY) return json({ error: "Cloudflare Secret STATYX_API_KEY fehlt.", games: [] }, 503);
  const errors = {};
  let games = [];
  let scheduleSource = "";
  try {
    const schedule = await statyx("/nba/schedule?limit=100", env.STATYX_API_KEY);
    games = rows(schedule).map(normalizeStatyxGame).filter(Boolean);
    scheduleSource = "Statyx";
  } catch (e) { errors.statyxSchedule = e.message; }

  // ESPN is a free, unauthenticated fallback and also supplies live scoreboard values.
  if (!games.length) {
    try {
      const espn = await fetchJson(ESPN_SCOREBOARD);
      games = rows(espn).map(normalizeEspnGame).filter(Boolean);
      scheduleSource = "ESPN-Fallback";
    } catch (e) { errors.espnScoreboard = e.message; }
  } else {
    // Merge ESPN scores/status into matching Statyx games where team abbreviations match.
    try {
      const espn = await fetchJson(ESPN_SCOREBOARD);
      const live = rows(espn).map(normalizeEspnGame).filter(Boolean);
      const byTeams = new Map(live.map(g => [`${g.away}|${g.home}`, g]));
      for (const g of games) {
        const e = byTeams.get(`${g.away}|${g.home}`);
        if (e) {
          if (e.score.home !== null) g.score.home = e.score.home;
          if (e.score.away !== null) g.score.away = e.score.away;
          if (e.gameStatusText) g.gameStatusText = e.gameStatusText;
        }
      }
    } catch (e) { errors.espnScoreboard = e.message; }
  }

  const injuryResult = await getInjuries(env.STATYX_API_KEY);
  const injuryRows = Array.isArray(injuryResult) ? injuryResult : [];
  return json({
    source: "Statyx + ESPN (kostenlose Datenquellen)",
    scheduleSource: scheduleSource || "keine",
    updatedAt: new Date().toISOString(),
    games,
    injuries: mapInjuries(injuryRows),
    injuryRows,
    diagnostics: { gamesReceived: games.length, injuriesReceived: injuryRows.length, errors },
    note: "Spielplan/Spielstände werden aus Statyx und ESPN geladen. Spielerprognosen bleiben leer, bis verifizierte historische Boxscore-Daten verfügbar sind. Es werden keine Werte erfunden."
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (url.pathname === "/api/health") {
      return json({ ok: true, statyxKeyConfigured: Boolean(env.STATYX_API_KEY), service: "NBA Predict", dataSources: ["Statyx", "ESPN"], bigBallsData: false });
    }
    if (url.pathname === "/api/nba-data") {
      if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
      try { return await handleData(env); }
      catch (e) { return json({ error: e.message, games: [], source: "Statyx + ESPN" }, 502); }
    }
    if (url.pathname === "/api/statyx-test") {
      if (!env.STATYX_API_KEY) return json({ ok: false, error: "Cloudflare Secret STATYX_API_KEY fehlt." }, 503);
      const checks = await Promise.all([
        ["schedule", "/nba/schedule?limit=5"], ["players", "/nba/players?limit=5"],
        ["injuries", "/nba/injuries"], ["standings", "/nba/standings"]
      ].map(async ([name, path]) => {
        try { const body = await statyx(path, env.STATYX_API_KEY); return [name, { ok: true, status: 200, rows: rows(body).length }]; }
        catch (e) { return [name, { ok: false, error: e.message }]; }
      }));
      let espn = { ok: false };
      try { const body = await fetchJson(ESPN_SCOREBOARD); espn = { ok: true, events: rows(body).length }; }
      catch (e) { espn = { ok: false, error: e.message }; }
      return json({ ok: checks.every(([,v]) => v.ok) && espn.ok, statyx: Object.fromEntries(checks), espn });
    }
    return env.ASSETS.fetch(request);
  }
};
