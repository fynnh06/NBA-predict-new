const API = "https://api.bigballsdata.com";
const HEADERS = { "Accept": "application/json" };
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
function arr(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.data)) return payload.data;
  if (Array.isArray(payload?.matches)) return payload.matches;
  if (Array.isArray(payload?.games)) return payload.games;
  return [];
}
function teamCode(team) {
  return String(team?.abbreviation || team?.code || team?.short_name || team?.name || "").toUpperCase();
}
function teamName(team) {
  return team?.full_name || team?.display_name || team?.name || team?.short_name || "Unbekannt";
}
function normalizeGame(g) {
  const home = g.home_team || g.home || g.teams?.home || {};
  const away = g.away_team || g.away || g.teams?.away || {};
  const score = g.score || {};
  const status = g.status || g.game_status || {};
  const statusText = typeof status === "string" ? status : (status.long || status.name || status.short || g.status_text || "");
  const date = g.start_time || g.startTime || g.date || g.game_date || g.scheduled_at || "";
  return {
    gameId: String(g.game_id || g.id || g.match_id || `${teamCode(away)}-${teamCode(home)}-${date}`),
    away: teamCode(away), awayName: teamName(away),
    home: teamCode(home), homeName: teamName(home),
    gameTimeUTC: date,
    gameStatusText: String(statusText || "Status nicht angegeben"),
    score: {
      away: score.away ?? g.away_score ?? g.away_points ?? null,
      home: score.home ?? g.home_score ?? g.home_points ?? null
    },
    awayWinProbability: null,
    homeWinProbability: null,
    predictionAvailable: false,
    predictionSource: "Noch keine Modellprognose – Quelldaten werden geprüft",
    out: [], watch: [], match: [], players: [], playerProjectionsAvailable: false
  };
}
async function apiFetch(path, key) {
  const response = await fetch(`${API}${path}`, {
    headers: { ...HEADERS, Authorization: `Bearer ${key}` }
  });
  const body = await response.text();
  let parsed;
  try { parsed = JSON.parse(body); } catch { parsed = { raw: body.slice(0, 500) }; }
  if (!response.ok) {
    const message = parsed?.error?.message || parsed?.message || `BigBallsData HTTP ${response.status}`;
    throw new Error(message);
  }
  return parsed;
}
async function handleData(env) {
  if (!env.BIGBALLSDATA_API_KEY) {
    return json({ error: "Cloudflare Secret BIGBALLSDATA_API_KEY fehlt.", games: [] }, 503);
  }
  try {
    const [schedule, injuryResult] = await Promise.all([
      apiFetch("/v1/matches?sport=basketball&league=nba", env.BIGBALLSDATA_API_KEY),
      apiFetch("/v1/injuries?sport=basketball", env.BIGBALLSDATA_API_KEY).catch(() => null)
    ]);
    const games = arr(schedule).map(normalizeGame).filter(g => g.away && g.home);
    const injuryRows = arr(injuryResult);
    return json({
      updatedAt: new Date().toISOString(), games,
      injuries: injuryRows,
      injuryReportLoaded: Boolean(injuryResult),
      model: "NBA Predict – Modellprognosen werden erst nach Prüfung der tatsächlichen API-Felder aktiviert",
      note: "Spielplan und Verletzungsdaten stammen von BigBallsData. Fehlende Werte werden nicht geschätzt."
    });
  } catch (error) {
    return json({ error: error.message, games: [], source: "BigBallsData", hint: "Prüfe API-Key, Key-Scopes und BigBallsData-Verfügbarkeit. Es werden keine Beispieldaten angezeigt." }, 502);
  }
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (url.pathname === "/api/health") {
      return json({ ok: true, keyConfigured: Boolean(env.BIGBALLSDATA_API_KEY), service: "NBA Predict" });
    }
    if (url.pathname === "/api/nba-data") {
      if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
      return handleData(env);
    }
    return env.ASSETS.fetch(request);
  }
};
