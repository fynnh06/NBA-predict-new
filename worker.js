const API = "https://api.bigballsdata.com";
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

function rowsFrom(value, depth = 0) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object" || depth > 4) return [];
  for (const key of ["data", "matches", "games", "results", "items", "injuries"]) {
    if (Array.isArray(value[key])) return value[key];
  }
  for (const key of ["data", "result", "response"]) {
    if (value[key] && typeof value[key] === "object") {
      const found = rowsFrom(value[key], depth + 1);
      if (found.length) return found;
    }
  }
  return [];
}

const TEAM_CODES = {
  "ATLANTA HAWKS":"ATL", "BOSTON CELTICS":"BOS", "BROOKLYN NETS":"BKN",
  "CHARLOTTE HORNETS":"CHA", "CHICAGO BULLS":"CHI", "CLEVELAND CAVALIERS":"CLE",
  "DALLAS MAVERICKS":"DAL", "DENVER NUGGETS":"DEN", "DETROIT PISTONS":"DET",
  "GOLDEN STATE WARRIORS":"GSW", "HOUSTON ROCKETS":"HOU", "INDIANA PACERS":"IND",
  "LOS ANGELES CLIPPERS":"LAC", "LOS ANGELES LAKERS":"LAL", "MEMPHIS GRIZZLIES":"MEM",
  "MIAMI HEAT":"MIA", "MILWAUKEE BUCKS":"MIL", "MINNESOTA TIMBERWOLVES":"MIN",
  "NEW ORLEANS PELICANS":"NOP", "NEW YORK KNICKS":"NYK", "OKLAHOMA CITY THUNDER":"OKC",
  "ORLANDO MAGIC":"ORL", "PHILADELPHIA 76ERS":"PHI", "PHOENIX SUNS":"PHX",
  "PORTLAND TRAIL BLAZERS":"POR", "SACRAMENTO KINGS":"SAC", "SAN ANTONIO SPURS":"SAS",
  "TORONTO RAPTORS":"TOR", "UTAH JAZZ":"UTA", "WASHINGTON WIZARDS":"WAS"
};

function teamObject(game, side) {
  const cap = side[0].toUpperCase() + side.slice(1);
  return game[`${side}_team`] || game[side] || game.teams?.[side] || game[`${side}Team`] || {};
}
function teamName(team) {
  if (typeof team === "string") return team;
  return team?.full_name || team?.display_name || team?.name || team?.short_name || team?.nickname || "";
}
function teamCode(team) {
  if (typeof team === "string") return TEAM_CODES[team.toUpperCase()] || "";
  const explicit = team?.abbreviation || team?.abbr || team?.code || team?.short_code || team?.short_name;
  if (explicit && String(explicit).length <= 4) return String(explicit).toUpperCase();
  const name = teamName(team).toUpperCase().replace(/\s+/g, " ").trim();
  return TEAM_CODES[name] || "";
}
function firstValue(...values) {
  return values.find(value => value !== undefined && value !== null && value !== "");
}
function normalizeGame(game) {
  const home = teamObject(game, "home");
  const away = teamObject(game, "away");
  const homeCode = teamCode(home);
  const awayCode = teamCode(away);
  const score = game.score || game.scores || {};
  const statusValue = game.status;
  const status = typeof statusValue === "string"
    ? statusValue
    : firstValue(statusValue?.long, statusValue?.name, statusValue?.short, game.status_text, game.game_status_text, "Status nicht angegeben");
  const kickoff = firstValue(game.kickoff_utc, game.start_time, game.startTime, game.scheduled_at, game.date, game.game_date, null);
  const id = firstValue(game.match_id, game.game_id, game.id, game.event_id, null);
  return {
    gameId: id ? String(id) : `${awayCode}-${homeCode}-${kickoff || "unknown"}`,
    away: awayCode,
    awayName: teamName(away) || awayCode,
    home: homeCode,
    homeName: teamName(home) || homeCode,
    gameTimeUTC: kickoff,
    gameStatusText: String(status),
    score: {
      away: firstValue(score.away, score.away_score, game.away_score, game.away_points, null),
      home: firstValue(score.home, score.home_score, game.home_score, game.home_points, null)
    },
    awayWinProbability: null,
    homeWinProbability: null,
    predictionAvailable: false,
    predictionSource: "Noch keine belastbare Modellprognose verfügbar",
    out: [], watch: [], match: [], players: [], playerProjectionsAvailable: false
  };
}

async function apiFetch(path, key) {
  const response = await fetch(`${API}${path}`, {
    method: "GET",
    headers: { "Accept": "application/json", "Authorization": `Bearer ${key}` }
  });
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; }
  catch { body = { message: text.slice(0, 300) }; }
  if (!response.ok) {
    const detail = body?.error?.message || body?.message || body?.detail || `HTTP ${response.status}`;
    const error = new Error(String(detail));
    error.status = response.status;
    throw error;
  }
  return body;
}

async function handleData(env) {
  if (!env.BIGBALLSDATA_API_KEY) {
    return json({ error: "Cloudflare Secret BIGBALLSDATA_API_KEY fehlt.", games: [] }, 503);
  }
  try {
    const [scheduleResult, injuryResult] = await Promise.all([
      apiFetch("/v1/matches?sport=basketball&league=nba", env.BIGBALLSDATA_API_KEY),
      apiFetch("/v1/injuries?sport=basketball", env.BIGBALLSDATA_API_KEY).catch(error => ({ _error: error.message }))
    ]);
    const rawGames = rowsFrom(scheduleResult);
    const games = rawGames.map(normalizeGame).filter(game => game.away && game.home);
    const injuryRows = rowsFrom(injuryResult);
    const scheduleMeta = scheduleResult?.meta || scheduleResult?.pagination || null;

    return json({
      source: "BigBallsData",
      updatedAt: new Date().toISOString(),
      games,
      injuries: injuryRows,
      injuryReportLoaded: !injuryResult?._error,
      injuryError: injuryResult?._error || null,
      diagnostics: {
        scheduleRowsReceived: rawGames.length,
        gamesNormalized: games.length,
        scheduleMeta,
        scheduleTopLevelKeys: Object.keys(scheduleResult || {}).slice(0, 20)
      },
      model: "NBA Predict – statistische Prognosen werden erst nach Verfügbarkeit der benötigten Quelldaten angezeigt",
      note: games.length
        ? "Spielplan von BigBallsData geladen. Nicht gelieferte Werte bleiben leer."
        : "BigBallsData hat geantwortet, aber es konnten keine Spiele mit eindeutig erkannten Heim- und Auswärtsteams normalisiert werden. Diagnoseinformationen sind enthalten."
    });
  } catch (error) {
    return json({
      error: `BigBallsData-Abfrage fehlgeschlagen: ${error.message}`,
      upstreamStatus: error.status || null,
      games: [],
      source: "BigBallsData",
      hint: "Prüfe, ob das Secret BIGBALLSDATA_API_KEY gespeichert ist und der Key den Scope read:matches besitzt."
    }, 502);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (url.pathname === "/api/health") {
      return json({ ok: true, keyConfigured: Boolean(env.BIGBALLSDATA_API_KEY), service: "NBA Predict", dataSource: "BigBallsData" });
    }
    if (url.pathname === "/api/nba-data") {
      if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
      return handleData(env);
    }
    return env.ASSETS.fetch(request);
  }
};
