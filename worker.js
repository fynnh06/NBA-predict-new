
const STATYX_BASE = "https://api.statyx.io/v1";
const ESPN_SCOREBOARD = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard";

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

function getTargetSlateDate(now = new Date()) {
  const p = germanDateParts(now);
  const today = `${p.year}-${p.month}-${p.day}`;
  return p.hour < 12 ? addDays(today, -1) : today;
}

function easternDate(value) {
  if (!value) return null;

  const text = String(value);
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

async function cacheGet(env, key) {
  if (!env.NBA_CACHE) return null;

  try {
    const value = await env.NBA_CACHE.get(key);
    return value ? JSON.parse(value) : null;
  } catch {
    return null;
  }
}

async function cachePut(env, key, value, ttl = 2592000) {
  if (!env.NBA_CACHE) return false;

  try {
    await env.NBA_CACHE.put(
      key,
      JSON.stringify(value),
      { expirationTtl: ttl }
    );
    return true;
  } catch {
    return false;
  }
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
    homeTeamId: home.team.id || null,
    awayTeamId: away.team.id || null,
    gameTimeUTC: event.date || null,
    slateDate: easternDate(event.date),
    gameStatusText:
      comp.status?.type?.detail ||
      comp.status?.type?.description ||
      "Geplant",
    completed: comp.status?.type?.completed === true,
    score: {
      home: home.score ?? null,
      away: away.score ?? null
    },
    homeWinProbability: null,
    awayWinProbability: null,
    predictionAvailable: false,
    predictionSource: "Noch keine validierte Modellprognose verfügbar",
    out: [],
    watch: [],
    match: [],
    players: [],
    playerProjectionsAvailable: false
  };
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

  return {
    gameId: String(g.game_id || g.id || `${awayCode}-${homeCode}-${start || index}`),
    home: homeCode,
    away: awayCode,
    homeName,
    awayName,
    gameTimeUTC: start,
    slateDate: easternDate(g.game_date || start),
    gameStatusText: status,
    score: { home: hs, away: as },
    homeWinProbability: null,
    awayWinProbability: null,
    predictionAvailable: false,
    predictionSource: "Noch keine validierte Modellprognose verfügbar",
    out: [],
    watch: [],
    match: [],
    players: [],
    playerProjectionsAvailable: false
  };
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

function scoreboardEvents(body) {
  if (Array.isArray(body?.events)) return body.events;
  return rows(body);
}

async function getHistoricalScoreboard(env, date) {
  const key = `espn:scoreboard:${date}`;
  const cached = await cacheGet(env, key);

  if (cached) {
    return { events: cached, cached: true };
  }

  const compactDate = date.replace(/-/g, "");
  const url = `${ESPN_SCOREBOARD}?dates=${compactDate}&limit=100`;

  const body = await fetchJSON(url);
  const events = scoreboardEvents(body);

  await cachePut(env, key, events, 2592000);

  return { events, cached: false };
}

async function getHistoricalGames(env, targetDate) {
  const allGames = [];
  const errors = [];
  let cacheHits = 0;
  let cacheMisses = 0;

  // Die letzten 30 Kalendertage vor dem aktuellen NBA-Spieltag.
  const dates = [];

  for (let i = 1; i <= 30; i++) {
    dates.push(addDays(targetDate, -i));
  }

  // Maximal fünf parallele ESPN-Abfragen.
  for (let i = 0; i < dates.length; i += 5) {
    const batch = dates.slice(i, i + 5);

    const results = await Promise.all(
      batch.map(async date => {
        try {
          const result = await getHistoricalScoreboard(env, date);
          if (result.cached) cacheHits++;
          else cacheMisses++;
          return { date, events: result.events };
        } catch (error) {
          errors.push({ date, message: error.message });
          return { date, events: [] };
        }
      })
    );

    for (const result of results) {
      for (const event of result.events) {
        const game = espnGame(event);

        if (
          game &&
          game.completed &&
          game.score.home !== null &&
          game.score.away !== null
        ) {
          allGames.push(game);
        }
      }
    }
  }

  const unique = new Map();

  for (const game of allGames) {
    unique.set(game.gameId, game);
  }

  return {
    games: [...unique.values()],
    cacheHits,
    cacheMisses,
    errors
  };
}

function calculateTeamForm(teamCode, historicalGames) {
  const teamGames = historicalGames
    .filter(game =>
      game.home === teamCode || game.away === teamCode
    )
    .sort((a, b) =>
      new Date(b.gameTimeUTC) - new Date(a.gameTimeUTC)
    );

  const last5 = teamGames.slice(0, 5);
  const last10 = teamGames.slice(0, 10);

  function summarize(games) {
    if (!games.length) {
      return {
        games: 0,
        wins: 0,
        losses: 0,
        winRate: null,
        averagePointsFor: null,
        averagePointsAgainst: null,
        averagePointDifferential: null
      };
    }

    let wins = 0;
    let pointsFor = 0;
    let pointsAgainst = 0;

    for (const game of games) {
      const isHome = game.home === teamCode;
      const own = Number(isHome ? game.score.home : game.score.away);
      const opponent = Number(isHome ? game.score.away : game.score.home);

      pointsFor += own;
      pointsAgainst += opponent;

      if (own > opponent) wins++;
    }

    const count = games.length;
    const losses = count - wins;
    const averageFor = pointsFor / count;
    const averageAgainst = pointsAgainst / count;

    return {
      games: count,
      wins,
      losses,
      winRate: Number((wins / count).toFixed(3)),
      averagePointsFor: Number(averageFor.toFixed(1)),
      averagePointsAgainst: Number(averageAgainst.toFixed(1)),
      averagePointDifferential: Number(
        (averageFor - averageAgainst).toFixed(1)
      )
    };
  }

  let streak = { type: "NONE", count: 0 };

  if (teamGames.length) {
    const first = teamGames[0];
    const isHome = first.home === teamCode;
    const won = Number(isHome ? first.score.home : first.score.away) >
      Number(isHome ? first.score.away : first.score.home);

    streak = {
      type: won ? "WIN" : "LOSS",
      count: 0
    };

    for (const game of teamGames) {
      const home = game.home === teamCode;
      const teamScore = Number(home ? game.score.home : game.score.away);
      const opponentScore = Number(home ? game.score.away : game.score.home);
      const gameWon = teamScore > opponentScore;

      if (gameWon !== won) break;
      streak.count++;
    }
  }

  const homeGames = teamGames.filter(g => g.home === teamCode);
  const awayGames = teamGames.filter(g => g.away === teamCode);

  function record(games) {
    let wins = 0;

    for (const game of games) {
      const home = game.home === teamCode;
      const own = Number(home ? game.score.home : game.score.away);
      const opponent = Number(home ? game.score.away : game.score.home);
      if (own > opponent) wins++;
    }

    return {
      games: games.length,
      wins,
      losses: games.length - wins
    };
  }

  return {
    team: teamCode,
    last5: summarize(last5),
    last10: summarize(last10),
    streak,
    homeRecord: record(homeGames),
    awayRecord: record(awayGames),
    gamesFound: teamGames.length,
    lastGameDate: teamGames[0]?.slateDate || null,
    source: "ESPN abgeschlossene Spiele"
  };
}

async function handleData(env) {
  if (!env.STATYX_API_KEY) {
    return json({
      error: "Cloudflare Secret STATYX_API_KEY fehlt.",
      games: []
    }, 503);
  }

  if (!env.NBA_CACHE) {
    return json({
      error: "KV-Binding NBA_CACHE fehlt. Bitte wrangler.jsonc und Cloudflare Bindings prüfen.",
      games: []
    }, 503);
  }

  const errors = {};
  const targetDate = getTargetSlateDate();

  let statyxRows = [];
  let statyxGames = [];
  let espnGames = [];
  let scheduleSource = "";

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

  try {
    const espnDate = targetDate.replace(/-/g, "");

    const scoreboard = await fetchJSON(
      `${ESPN_SCOREBOARD}?dates=${espnDate}&limit=100`
    );

    espnGames = scoreboardEvents(scoreboard)
      .map(espnGame)
      .filter(Boolean)
      .filter(game => game.slateDate === targetDate);
  } catch (error) {
    errors.espnScoreboard = error.message;
  }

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

      if (live.score.home !== null) game.score.home = live.score.home;
      if (live.score.away !== null) game.score.away = live.score.away;
      if (live.gameStatusText) game.gameStatusText = live.gameStatusText;

      game.homeTeamId = live.homeTeamId;
      game.awayTeamId = live.awayTeamId;
    }
  }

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

  // Historische ESPN-Ergebnisse laden und im KV zwischenspeichern.
  const history = await getHistoricalGames(env, targetDate);

  if (history.errors.length) {
    errors.historicalScoreboards = history.errors;
  }

  const teamForms = {};

  for (const game of games) {
    teamForms[game.home] = calculateTeamForm(
      game.home,
      history.games
    );

    teamForms[game.away] = calculateTeamForm(
      game.away,
      history.games
    );

    game.teamForm = {
      home: teamForms[game.home],
      away: teamForms[game.away]
    };

    // Noch keine Prozentzahlen anzeigen, bevor das Modell validiert ist.
    game.homeWinProbability = null;
    game.awayWinProbability = null;
    game.predictionAvailable = false;
  }

  games.sort((a, b) =>
    new Date(a.gameTimeUTC || 0) - new Date(b.gameTimeUTC || 0)
  );

  return json({
    source: "Statyx + ESPN + Cloudflare KV",
    scheduleSource,
    targetSlateDate: targetDate,
    timezone: "Europe/Berlin",
    switchTime: "12:00",
    updatedAt: new Date().toISOString(),
    games,
    injuries: injuryData.injuries,
    injuryRows,
    teamForms,
    historicalData: {
      source: "ESPN Scoreboard",
      lookbackDays: 30,
      completedGamesFound: history.games.length,
      cacheHits: history.cacheHits,
      cacheMisses: history.cacheMisses,
      teamsAnalyzed: Object.keys(teamForms).length
    },
    diagnostics: {
      gamesReceived: games.length,
      statyxScheduleRows: statyxRows.length,
      statyxGamesForTargetDate: statyxGames.length,
      espnGamesForTargetDate: espnGames.length,
      injuriesReceived: injuryRows.length,
      historicalErrors: history.errors.length,
      errors
    },
    note: "Teamform und Momentum werden aus abgeschlossenen ESPN-Spielen berechnet. Sieg-Wahrscheinlichkeiten bleiben deaktiviert, bis das Modell mit historischen Daten validiert wurde."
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
        nbaCacheConfigured: Boolean(env.NBA_CACHE),
        service: "NBA Predict",
        dataSources: ["Statyx", "ESPN", "Cloudflare KV"],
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
          events: scoreboardEvents(body).length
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
