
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
  const aliases = {
    WSH: "WAS", BRK: "BKN", PHO: "PHX",
    GS: "GSW", NO: "NOP", SA: "SAS"
  };
  const code = String(value || "").toUpperCase();
  return aliases[code] || code;
}

// Aktuelles Datum und Uhrzeit in Deutschland
function germanDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Berlin",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23"
  }).formatToParts(date);

  const get = type => parts.find(p => p.type === type)?.value;

  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: Number(get("hour"))
  };
}

function addDays(dateString, days) {
  const [year, month, day] = dateString.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return date.toISOString().slice(0, 10);
}

// Vor 12 Uhr: heutiger NBA-Spieltag.
// Ab 12 Uhr: nächster NBA-Spieltag.
function getTargetSlateDate(now = new Date()) {
  const p = germanDateParts(now);
  const today = `${p.year}-${p.month}-${p.day}`;
  return p.hour >= 12 ? addDays(today, 1) : today;
}

function easternDate(value) {
  if (!value) return null;

  const text = String(value);

  // Reine Datumsangaben nicht durch Zeitzonen verschieben.
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;

  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);

  const get = type => parts.find(p => p.type === type)?.value;

  return `${get("year")}-${get("month")}-${get("day")}`;
}

function statyxGame(g, index) {
  const homeName =
    g.home_team_name || g.home?.name || g.home_team?.name || "";

  const awayName =
    g.visitor_team_name || g.away_team_name ||
    g.away?.name || g.away_team?.name || "";

  if (!homeName || !awayName) return null;

  const homeCode = aliasCode(
    g.home_team_abbr || g.home?.abbreviation ||
    g.home_team?.abbreviation
  );

  const awayCode = aliasCode(
    g.visitor_team_abbr || g.away_team_abbr ||
    g.away?.abbreviation || g.away_team?.abbreviation
  );

  const start =
    g.start_time || g.game_date || g.date ||
    g.scheduled_at || null;

  const slateDate = easternDate(g.game_date || start);
  const period = Number(g.period || 0);

  const hs = g.home_team_score ?? g.home_score ?? null;
  const as = g.visitor_team_score ??
    g.away_team_score ?? g.away_score ?? null;

  let status = "Geplant";

  if (g.status_text) status = String(g.status_text);
  else if (g.game_status_text) status = String(g.game_status_text);
  else if (g.status && !/^\d{4}-\d\d-\d\dT/.test(String(g.status))) {
    status = String(g.status);
  }

  if (period > 0) status = `Live · ${period}. Viertel`;

  if (
    hs !== null && as !== null &&
    period === 0 &&
    (Number(hs) !== 0 || Number(as) !== 0)
  ) {
    status = "Spielstand verfügbar";
  }

  return {
    gameId: String(g.game_id || g.id || `${awayCode}-${homeCode}-${start || index}`),
    home: homeCode,
    away: awayCode,
    homeName,
    awayName,
    gameTimeUTC: start,
    slateDate,
    gameStatusText: status,
    score: { home: hs, away: as },
    homeWinProbability: null,
    awayWinProbability: null,
    predictionAvailable: false,
    predictionSource: "Noch keine belastbare Modellprognose verfügbar",
    out: [],
    watch: [],
    match: [],
    players: [],
    playerProjectionsAvailable: false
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
    home: aliasCode(home.team.abbreviation),
    away: aliasCode(away.team.abbreviation),
    homeName: home.team.displayName || home.team.name,
    awayName: away.team.displayName || away.team.name,
    gameTimeUTC: event.date || null,
    slateDate: easternDate(event.date),
    gameStatusText:
      comp.status?.type?.detail ||
      comp.status?.type?.description ||
      "Geplant",
    score: {
      home: home.score ?? null,
      away: away.score ?? null
    },
    homeWinProbability: null,
    awayWinProbability: null,
    predictionAvailable: false,
    predictionSource: "Noch keine belastbare Modellprognose verfügbar",
    out: [],
    watch: [],
    match: [],
    players: [],
    playerProjectionsAvailable: false
  };
}

async function fetchJSON(url, headers = {}) {
  const response = await fetch(url, {
    headers: { Accept: "application/json", ...headers }
  });

  const raw = await response.text();
  let body;

  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    body = { message: raw.slice(0, 400) };
  }

  if (!response.ok) {
    throw new Error(
      `HTTP ${response.status}: ${
        body?.message || body?.error || "Datenquelle nicht erreichbar"
      }`
    );
  }

  return body;
}

async function statyx(path, key) {
  return fetchJSON(`${STATYX_BASE}${path}`, {
    "x-api-key": key
  });
}

function normalizeInjuryStatus(value) {
  const status = String(value || "")
    .toUpperCase()
    .replace(/[_-]+/g, " ");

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
    const name =
      item.player_name || item.full_name ||
      item.player?.name || item.name;

    const code = aliasCode(
      item.team_abbreviation ||
      item.team_abbr ||
      item.team?.abbreviation
    );

    const status = normalizeInjuryStatus(
      item.status || item.injury_status
    );

    if (!name || !code) continue;

    injuries[name] = status;

    (byTeam[code] ||= []).push({
      name,
      status,
      comment: item.comment || "",
      returnDate: item.return_date || null,
      updatedAt: item.updated_at || null
    });
  }

  for (const game of games) {
    const makeTeamOut = code => {
      const entries = byTeam[code] || [];

      const out = entries
        .filter(x => x.status === "OUT")
        .map(x => x.name);

      const watch = entries
        .filter(x =>
          ["DOUBTFUL", "QUESTIONABLE", "PROBABLE"].includes(x.status)
        )
        .map(x => `${x.name} (${x.status})`);

      return [code, out.join(", "), watch.join(", ")];
    };

    game.out = [
      makeTeamOut(game.away),
      makeTeamOut(game.home)
    ];

    game.injuryDetails = [
      ...(byTeam[game.away] || []),
      ...(byTeam[game.home] || [])
    ];

    game.watch = game.injuryDetails
      .filter(x => x.status !== "OUT")
      .map(x =>
        `${x.name}: ${x.status}${x.comment ? ` – ${x.comment}` : ""}`
      );
  }

  return { injuries, byTeam };
}

async function handleData(env) {
  if (!env.STATYX_API_KEY) {
    return json({
      error: "Cloudflare Secret STATYX_API_KEY fehlt.",
      games: []
    }, 503);
  }

  const errors = {};
  const targetDate = getTargetSlateDate();

  let statyxRows = [];
  let statyxGames = [];
  let espnGames = [];
  let scheduleSource = "";

  // Statyx gezielt nach dem gewünschten NBA-Spieltag fragen.
  try {
    const schedule = await statyx(
      `/nba/schedule?date=${targetDate}&limit=100`,
      env.STATYX_API_KEY
    );

    statyxRows = rows(schedule);
    statyxGames = statyxRows
      .map(statyxGame)
      .filter(Boolean)
      .filter(game => game.slateDate === targetDate);

    if (statyxGames.length) scheduleSource = "Statyx";
  } catch (error) {
    errors.statyxSchedule = error.message;
  }

  // ESPN gezielt für denselben NBA-Spieltag abrufen.
  try {
    const espnDate = targetDate.replace(/-/g, "");
    const scoreboard = await fetchJSON(
      `${ESPN_SCOREBOARD}?dates=${espnDate}`
    );

    espnGames = rows(scoreboard)
      .map(espnGame)
      .filter(Boolean)
      .filter(game => game.slateDate === targetDate);
  } catch (error) {
    errors.espnScoreboard = error.message;
  }

  // Statyx bevorzugen; ESPN ergänzt Live-Spielstände.
  let games = statyxGames;

  if (!games.length && espnGames.length) {
    games = espnGames;
    scheduleSource = "ESPN-Fallback";
  } else if (games.length) {
    const byTeams = new Map(
      espnGames.map(g => [`${g.away}|${g.home}`, g])
    );

    for (const game of games) {
      const live = byTeams.get(`${game.away}|${game.home}`);
      if (!live) continue;

      if (live.score.home !== null) {
        game.score.home = live.score.home;
      }

      if (live.score.away !== null) {
        game.score.away = live.score.away;
      }

      if (live.gameStatusText) {
        game.gameStatusText = live.gameStatusText;
      }
    }
  }

  // Verletzungen weiterhin aus Statyx laden.
  let injuryRows = [];

  try {
    const injuryBody = await statyx(
      "/nba/injuries",
      env.STATYX_API_KEY
    );

    injuryRows = rows(injuryBody);
  } catch (error) {
    errors.statyxInjuries = error.message;
  }

  const injuryData = buildInjuryData(injuryRows, games);

  // Chronologisch sortieren.
  games.sort((a, b) =>
    new Date(a.gameTimeUTC || 0) - new Date(b.gameTimeUTC || 0)
  );

  return json({
    source: "Statyx + ESPN (kostenlose Datenquellen)",
    scheduleSource,
    targetSlateDate: targetDate,
    timezone: "Europe/Berlin",
    switchTime: "12:00",
    updatedAt: new Date().toISOString(),
    games,
    injuries: injuryData.injuries,
    injuryRows,
    diagnostics: {
      gamesReceived: games.length,
      statyxScheduleRows: statyxRows.length,
      statyxGamesForTargetDate: statyxGames.length,
      espnGamesForTargetDate: espnGames.length,
      injuriesReceived: injuryRows.length,
      errors
    },
    note: games.length
      ? "Es werden nur Spiele des ausgewählten NBA-Spieltags angezeigt."
      : `Für den NBA-Spieltag ${targetDate} wurden keine Spiele gefunden.`
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS });
    }

    if (url.pathname === "/api/health") {
      return json({
        ok: true,
        statyxKeyConfigured: Boolean(env.STATYX_API_KEY),
        service: "NBA Predict",
        dataSources: ["Statyx", "ESPN"],
        bigBallsData: false
      });
    }

    if (url.pathname === "/api/nba-data") {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405);
      }

      try {
        return await handleData(env);
      } catch (error) {
        return json({
          error: error.message,
          games: [],
          source: "Statyx + ESPN"
        }, 502);
      }
    }

    if (url.pathname === "/api/statyx-test") {
      if (!env.STATYX_API_KEY) {
        return json({
          ok: false,
          error: "Cloudflare Secret STATYX_API_KEY fehlt."
        }, 503);
      }

      const checks = await Promise.all([
        ["schedule", "/nba/schedule?limit=5"],
        ["players", "/nba/players?limit=5"],
        ["injuries", "/nba/injuries"],
        ["standings", "/nba/standings"]
      ].map(async ([name, path]) => {
        try {
          const body = await statyx(path, env.STATYX_API_KEY);
          return [name, {
            ok: true,
            status: 200,
            rows: rows(body).length
          }];
        } catch (error) {
          return [name, {
            ok: false,
            error: error.message
          }];
        }
      }));

      let espn = { ok: false };

      try {
        const body = await fetchJSON(ESPN_SCOREBOARD);
        espn = {
          ok: true,
          events: rows(body).length
        };
      } catch (error) {
        espn = {
          ok: false,
          error: error.message
        };
      }

      return json({
        ok: checks.every(([, value]) => value.ok) && espn.ok,
        statyx: Object.fromEntries(checks),
        espn
      });
    }

    return env.ASSETS.fetch(request);
  }
};
