const STATYX_BASE = "https://api.statyx.io/v1";
const ESPN_SCOREBOARD = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard";
const ESPN_INJURIES = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/injuries";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "no-store"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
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
function aliasCode(value) {
  const aliases = { WSH: "WAS", BRK: "BKN", PHO: "PHX", GS: "GSW", NO: "NOP", SA: "SAS" };
  const code = String(value || "").toUpperCase();
  return aliases[code] || code;
}
function statyxGame(g, index) {
  // Statyx /nba/schedule liefert laut Diagnose flache Felder, nicht home_team.name.
  const homeName = g.home_team_name || g.home?.name || g.home_team?.name || "";
  const awayName = g.visitor_team_name || g.away_team_name || g.away?.name || g.away_team?.name || "";
  if (!homeName || !awayName) return null;
  const homeCode = aliasCode(g.home_team_abbr || g.home?.abbreviation || g.home_team?.abbreviation);
  const awayCode = aliasCode(g.visitor_team_abbr || g.away_team_abbr || g.away?.abbreviation || g.away_team?.abbreviation);
  const start = g.start_time || g.game_date || g.date || g.scheduled_at || null;
  const period = Number(g.period || 0);
  const hs = g.home_team_score ?? g.home_score ?? null;
  const as = g.visitor_team_score ?? g.away_team_score ?? g.away_score ?? null;
  let status = "Geplant";
  if (g.status_text) status = String(g.status_text);
  else if (g.game_status_text) status = String(g.game_status_text);
  else if (g.status && !/^\d{4}-\d\d-\d\dT/.test(String(g.status))) status = String(g.status);
  else if (g.postseason && period === 0) status = "Postseason";
  if (period > 0) status = `Live · ${period}. Viertel`;
  if (hs !== null && as !== null && period === 0 && (Number(hs) !== 0 || Number(as) !== 0)) status = "Spielstand verfügbar";
  return {
    gameId: String(g.game_id || g.id || `${awayCode}-${homeCode}-${start || index}`),
    home: homeCode, away: awayCode, homeName, awayName,
    gameTimeUTC: start,
    gameStatusText: status,
    score: { home: hs, away: as },
    homeWinProbability: null, awayWinProbability: null, predictionAvailable: false,
    predictionSource: "Noch keine belastbare Modellprognose verfügbar",
    out: [], watch: [], match: [], players: [], playerProjectionsAvailable: false
  };
}
function espnGame(event) {
  const comp = event.competitions?.[0];
  const competitors = comp?.competitors || [];
  const home = competitors.find(x => x.homeAway === "home");
  const away = competitors.find(x => x.homeAway === "away");
  if (!home?.team || !away?.team) return null;
  return {
    gameId: String(event.id),
    home: aliasCode(home.team.abbreviation), away: aliasCode(away.team.abbreviation),
    homeName: home.team.displayName || home.team.name,
    awayName: away.team.displayName || away.team.name,
    gameTimeUTC: event.date || null,
    gameStatusText: comp.status?.type?.detail || comp.status?.type?.description || "Geplant",
    score: { home: home.score ?? null, away: away.score ?? null },
    homeWinProbability: null, awayWinProbability: null, predictionAvailable: false,
    predictionSource: "Noch keine belastbare Modellprognose verfügbar",
    out: [], watch: [], match: [], players: [], playerProjectionsAvailable: false
  };
}
async function fetchJSON(url, headers = {}) {
  const response = await fetch(url, { headers: { Accept: "application/json", ...headers } });
  const raw = await response.text();
  let body;
  try { body = raw ? JSON.parse(raw) : {}; } catch { body = { message: raw.slice(0, 400) }; }
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${body?.message || body?.error || "Datenquelle nicht erreichbar"}`);
  return body;
}
async function statyx(path, key) {
  return fetchJSON(`${STATYX_BASE}${path}`, { "x-api-key": key });
}
function normalizeInjuryStatus(value) {
  const status = String(value || "").toUpperCase().replace(/[_-]+/g, " ");
  if (/OUT|INACTIVE|INJURED RESERVE/.test(status)) return "OUT";
  if (/DOUBTFUL/.test(status)) return "DOUBTFUL";
  if (/QUESTIONABLE|DAY TO DAY|GTD/.test(status)) return "QUESTIONABLE";
  if (/PROBABLE/.test(status)) return "PROBABLE";
  if (/AVAILABLE|ACTIVE/.test(status)) return "AVAILABLE";
  return status || "UNKNOWN";
}
function buildInjuryData(injuryRows, games) {
  const injuries = {};
  const byTeam = {};
  for (const item of injuryRows) {
    const name = item.player_name || item.full_name || item.player?.name || item.name;
    const code = aliasCode(item.team_abbreviation || item.team_abbr || item.team?.abbreviation);
    const status = normalizeInjuryStatus(item.status || item.injury_status);
    if (!name || !code) continue;
    injuries[name] = status;
    (byTeam[code] ||= []).push({ name, status, comment: item.comment || "", returnDate: item.return_date || null, updatedAt: item.updated_at || null });
  }
  for (const game of games) {
    const makeTeamOut = code => {
      const entries = byTeam[code] || [];
      const out = entries.filter(x => x.status === "OUT").map(x => x.name);
      const watch = entries.filter(x => ["DOUBTFUL", "QUESTIONABLE", "PROBABLE"].includes(x.status)).map(x => `${x.name} (${x.status})`);
      return [code, out.join(", "), watch.join(", ")];
    };
    game.out = [makeTeamOut(game.away), makeTeamOut(game.home)];
    game.injuryDetails = [...(byTeam[game.away] || []), ...(byTeam[game.home] || [])];
    game.watch = game.injuryDetails.filter(x => x.status !== "OUT").map(x => `${x.name}: ${x.status}${x.comment ? ` – ${x.comment}` : ""}`);
  }
  return { injuries, byTeam };
}
async function handleData(env) {
  if (!env.STATYX_API_KEY) return json({ error: "Cloudflare Secret STATYX_API_KEY fehlt.", games: [] }, 503);
  const errors = {};
  let games = [];
  let scheduleSource = "";
  try {
    const schedule = await statyx("/nba/schedule?limit=100", env.STATYX_API_KEY);
    games = rows(schedule).map(statyxGame).filter(Boolean);
    if (games.length) scheduleSource = "Statyx";
    else errors.statyxSchedule = "Statyx lieferte keine auswertbaren Spiele (Feldschema prüfen).";
  } catch (error) { errors.statyxSchedule = error.message; }

  let espnGames = [];
  try {
    const scoreboard = await fetchJSON(ESPN_SCOREBOARD);
    espnGames = rows(scoreboard).map(espnGame).filter(Boolean);
    if (!games.length && espnGames.length) {
      games = espnGames;
      scheduleSource = "ESPN-Fallback";
    } else if (games.length) {
      const byTeams = new Map(espnGames.map(g => [`${g.away}|${g.home}`, g]));
      for (const game of games) {
        const live = byTeams.get(`${game.away}|${game.home}`);
        if (!live) continue;
        if (live.score.home !== null) game.score.home = live.score.home;
        if (live.score.away !== null) game.score.away = live.score.away;
        if (live.gameStatusText) game.gameStatusText = live.gameStatusText;
      }
    }
  } catch (error) { errors.espnScoreboard = error.message; }

  let injuryRows = [];
  try {
    const injuryBody = await statyx("/nba/injuries", env.STATYX_API_KEY);
    injuryRows = rows(injuryBody);
  } catch (error) { errors.statyxInjuries = error.message; }
  const injuryData = buildInjuryData(injuryRows, games);

  return json({
    source: "Statyx + ESPN (kostenlose Datenquellen)", scheduleSource,
    updatedAt: new Date().toISOString(), games,
    injuries: injuryData.injuries, injuryRows,
    diagnostics: { gamesReceived: games.length, statyxScheduleRows: games.length, injuriesReceived: injuryRows.length, errors },
    note: "Spielplan und Verletzungen werden aus Statyx geladen; ESPN ergänzt Live-Spielstände. Spieler-Prognosen werden erst mit verifizierten historischen Spielerwerten berechnet."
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
      catch (error) { return json({ error: error.message, games: [], source: "Statyx + ESPN" }, 502); }
    }
    if (url.pathname === "/api/statyx-test") {
      if (!env.STATYX_API_KEY) return json({ ok: false, error: "Cloudflare Secret STATYX_API_KEY fehlt." }, 503);
      const checks = await Promise.all([
        ["schedule", "/nba/schedule?limit=5"], ["players", "/nba/players?limit=5"],
        ["injuries", "/nba/injuries"], ["standings", "/nba/standings"]
      ].map(async ([name, path]) => {
        try { const body = await statyx(path, env.STATYX_API_KEY); return [name, { ok: true, status: 200, rows: rows(body).length }]; }
        catch (error) { return [name, { ok: false, error: error.message }]; }
      }));
      let espn = { ok: false };
      try { const body = await fetchJSON(ESPN_SCOREBOARD); espn = { ok: true, events: rows(body).length }; }
      catch (error) { espn = { ok: false, error: error.message }; }
      return json({ ok: checks.every(([, value]) => value.ok) && espn.ok, statyx: Object.fromEntries(checks), espn });
    }
    return env.ASSETS.fetch(request);
  }
};
