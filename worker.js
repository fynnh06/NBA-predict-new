const STATYX_BASE = "https://api.statyx.io/v1";
const ESPN_SCOREBOARD = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard";
const ESPN_SUMMARY = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary";

const MODEL_VERSION = "NBA Predict Experimental v1";
const HOME_ADVANTAGE = 2.2;
const PROBABILITY_SCALE = 11.5;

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
  return p.hour < 9 ? addDays(today, -1) : today;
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
    predictionSource: "Noch keine Modellprognose verfügbar",
    out: [],
    watch: [],
    match: [],
    players: [],
    playerStats: { home: [], away: [] },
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
    predictionSource: "Noch keine Modellprognose verfügbar",
    out: [],
    watch: [],
    match: [],
    players: [],
    playerStats: { home: [], away: [] },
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

  const dates = [];

  for (let i = 1; i <= 30; i++) {
    dates.push(addDays(targetDate, -i));
  }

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

// ---------------- EXPERIMENTELLES SIEGPROGNOSEN-MODELL ----------------

function calculateWinProbability(homeForm, awayForm) {
  if (
    !homeForm ||
    !awayForm ||
    homeForm.last5.games < 5 ||
    awayForm.last5.games < 5 ||
    homeForm.last10.games < 5 ||
    awayForm.last10.games < 5
  ) {
    return {
      available: false,
      reason: "Zu wenige historische Spiele für eine Prognose."
    };
  }

  const homeLast5 = homeForm.last5.averagePointDifferential;
  const homeLast10 = homeForm.last10.averagePointDifferential;
  const awayLast5 = awayForm.last5.averagePointDifferential;
  const awayLast10 = awayForm.last10.averagePointDifferential;

  const values = [homeLast5, homeLast10, awayLast5, awayLast10];

  if (values.some(value =>
    value === null || !Number.isFinite(Number(value))
  )) {
    return {
      available: false,
      reason: "Historische Punktedifferenzen fehlen."
    };
  }

  const homeStrength =
    Number(homeLast5) * 0.4 +
    Number(homeLast10) * 0.6;

  const awayStrength =
    Number(awayLast5) * 0.4 +
    Number(awayLast10) * 0.6;

  const expectedHomeMargin =
    homeStrength - awayStrength + HOME_ADVANTAGE;

  const rawHomeProbability =
    1 / (1 + Math.exp(-expectedHomeMargin / PROBABILITY_SCALE));

  const homeProbability = Math.round(rawHomeProbability * 100);
  const awayProbability = 100 - homeProbability;

  return {
    available: true,
    homeWinProbability: homeProbability,
    awayWinProbability: awayProbability,
    expectedHomeMargin: Number(expectedHomeMargin.toFixed(1)),
    homeStrength: Number(homeStrength.toFixed(1)),
    awayStrength: Number(awayStrength.toFixed(1)),
    homeAdvantage: HOME_ADVANTAGE,
    sample: {
      homeLast5Games: homeForm.last5.games,
      homeLast10Games: homeForm.last10.games,
      awayLast5Games: awayForm.last5.games,
      awayLast10Games: awayForm.last10.games
    },
    model: MODEL_VERSION,
    experimental: true
  };
}

// ---------------- BACKTEST ----------------

function calculateBacktest(historicalGames) {
  const sortedGames = [...historicalGames]
    .filter(game =>
      game.completed &&
      Number.isFinite(Number(game.score.home)) &&
      Number.isFinite(Number(game.score.away)) &&
      game.gameTimeUTC &&
      Number.isFinite(new Date(game.gameTimeUTC).getTime())
    )
    .sort((a, b) =>
      new Date(a.gameTimeUTC) - new Date(b.gameTimeUTC)
    );

  const predictions = [];
  let skippedGames = 0;

  for (const game of sortedGames) {
    const gameTime = new Date(game.gameTimeUTC).getTime();

    // Ausschließlich Spiele verwenden, die vor dem Testspiel beendet wurden.
    const previousGames = sortedGames.filter(previous => {
      if (previous.gameId === game.gameId) return false;

      const previousTime = new Date(previous.gameTimeUTC).getTime();
      return previousTime < gameTime;
    });

    const homeForm = calculateTeamForm(game.home, previousGames);
    const awayForm = calculateTeamForm(game.away, previousGames);

    const prediction = calculateWinProbability(homeForm, awayForm);

    if (!prediction.available) {
      skippedGames++;
      continue;
    }

    const homeScore = Number(game.score.home);
    const awayScore = Number(game.score.away);

    // Unentschieden sind in regulären NBA-Endergebnissen nicht gültig.
    if (homeScore === awayScore) {
      skippedGames++;
      continue;
    }

    const actualHomeWin = homeScore > awayScore ? 1 : 0;
    const probability = prediction.homeWinProbability / 100;

    predictions.push({
      gameId: game.gameId,
      date: game.slateDate,
      home: game.home,
      away: game.away,
      homeScore,
      awayScore,
      predictedHomeProbability: prediction.homeWinProbability,
      predictedAwayProbability: prediction.awayWinProbability,
      actualWinner: actualHomeWin ? game.home : game.away,
      predictedWinner:
        prediction.homeWinProbability >= 50 ? game.home : game.away,
      correct:
        (prediction.homeWinProbability >= 50) === (actualHomeWin === 1),
      brierScore: Math.pow(probability - actualHomeWin, 2),
      logLoss: -(
        actualHomeWin * Math.log(Math.max(probability, 0.000001)) +
        (1 - actualHomeWin) *
          Math.log(Math.max(1 - probability, 0.000001))
      )
    });
  }

  const count = predictions.length;

  if (!count) {
    return {
      available: false,
      model: MODEL_VERSION,
      reason: "Keine Spiele mit ausreichender vorheriger Datenbasis gefunden.",
      historicalGames: sortedGames.length,
      evaluatedGames: 0,
      skippedGames
    };
  }

  const correct = predictions.filter(game => game.correct).length;

  const totalBrier = predictions.reduce(
    (sum, game) => sum + game.brierScore, 0
  );

  const totalLogLoss = predictions.reduce(
    (sum, game) => sum + game.logLoss, 0
  );

  const accuracy = correct / count;
  const brierScore = totalBrier / count;
  const logLoss = totalLogLoss / count;

  const calibration = [
    { range: "50–59 %", min: 50, max: 60 },
    { range: "60–69 %", min: 60, max: 70 },
    { range: "70–79 %", min: 70, max: 80 },
    { range: "80–89 %", min: 80, max: 90 },
    { range: "90–100 %", min: 90, max: 101 }
  ].map(bucket => {
    const selected = predictions.filter(game =>
      game.predictedHomeProbability >= bucket.min &&
      game.predictedHomeProbability < bucket.max
    );

    const bucketWins = selected.filter(game =>
      game.actualWinner === game.home
    ).length;

    return {
      range: bucket.range,
      games: selected.length,
      predictedAverage: selected.length
        ? Number((
          selected.reduce(
            (sum, game) => sum + game.predictedHomeProbability, 0
          ) / selected.length
        ).toFixed(1))
        : null,
      actualHomeWinRate: selected.length
        ? Number((bucketWins / selected.length * 100).toFixed(1))
        : null
    };
  });

  return {
    available: true,
    model: MODEL_VERSION,
    experimental: true,
    period: {
      from: sortedGames[0]?.slateDate || null,
      to: sortedGames[sortedGames.length - 1]?.slateDate || null,
      lookbackDays: 30
    },
    historicalGames: sortedGames.length,
    evaluatedGames: count,
    skippedGames,
    metrics: {
      correctPredictions: correct,
      incorrectPredictions: count - correct,
      accuracyPercent: Number((accuracy * 100).toFixed(2)),
      brierScore: Number(brierScore.toFixed(4)),
      logLoss: Number(logLoss.toFixed(4))
    },
    baseline: {
      description: "50/50-Basisprognose",
      accuracyPercent: 50,
      brierScore: 0.25,
      logLoss: Number(Math.log(2).toFixed(4)),
      modelBrierImprovement: Number((0.25 - brierScore).toFixed(4)),
      modelLogLossImprovement: Number(
        (Math.log(2) - logLoss).toFixed(4)
      )
    },
    calibration,
    recentPredictions: predictions.slice(-20).reverse(),
    methodology: {
      last5Weight: 0.4,
      last10Weight: 0.6,
      homeAdvantagePoints: HOME_ADVANTAGE,
      probabilityScale: PROBABILITY_SCALE,
      minimumPreviousGamesPerTeam: 5,
      futureDataUsed: false,
      injuriesIncluded: false
    },
    warning: "Historische Auswertung auf Basis der verfügbaren letzten 30 Tage. Kleine Stichproben können stark schwanken. Dies ist kein Nachweis zukünftiger Prognosequalität."
  };
}

async function handleBacktest(env) {
  if (!env.NBA_CACHE) {
    return json({
      error: "KV-Binding NBA_CACHE fehlt."
    }, 503);
  }

  const targetDate = getTargetSlateDate();
  const history = await getHistoricalGames(env, targetDate);

  const result = calculateBacktest(history.games);

  return json({
    source: "ESPN + Cloudflare KV",
    generatedAt: new Date().toISOString(),
    historicalData: {
      completedGamesFound: history.games.length,
      cacheHits: history.cacheHits,
      cacheMisses: history.cacheMisses,
      errors: history.errors
    },
    backtest: result
  });
}

// ---------------- PLAYER BOXSCORES ----------------

function parseMinutes(value) {
  if (value === null || value === undefined || value === "") return null;

  const text = String(value).trim();

  if (/^\d+:\d{1,2}$/.test(text)) {
    const [minutes, seconds] = text.split(":").map(Number);
    return Number((minutes + seconds / 60).toFixed(2));
  }

  const number = Number(text);
  return Number.isFinite(number) ? number : null;
}

function normalizeStatName(value) {
  const name = String(value || "").toUpperCase().trim();

  const aliases = {
    PTS: "points",
    POINTS: "points",
    REB: "rebounds",
    REBOUNDS: "rebounds",
    AST: "assists",
    ASSISTS: "assists",
    MIN: "minutes",
    MINUTES: "minutes"
  };

  return aliases[name] || null;
}

function parseEspnBoxscore(body, game) {
  const result = {
    gameId: game.gameId,
    gameDate: game.slateDate,
    teams: {}
  };

  const teamBlocks = body?.boxscore?.players || [];

  for (const teamBlock of teamBlocks) {
    const teamCode = aliasCode(
      teamBlock.team?.abbreviation ||
      teamBlock.team?.shortDisplayName
    );

    if (!teamCode) continue;

    const players = new Map();
    const categories = teamBlock.statistics || [];

    for (const category of categories) {
      const names = category.names || category.labels || [];
      const athletes = category.athletes || [];

      for (const entry of athletes) {
        const athlete = entry.athlete || {};
        const playerId = String(athlete.id || athlete.displayName || "");

        if (!playerId) continue;

        const stats = entry.stats || [];
        const player = players.get(playerId) || {
          playerId: athlete.id ? String(athlete.id) : null,
          name: athlete.displayName || athlete.fullName || "Unbekannt",
          team: teamCode,
          points: null,
          rebounds: null,
          assists: null,
          minutes: null
        };

        for (let i = 0; i < names.length; i++) {
          const key = normalizeStatName(names[i]);
          if (!key) continue;

          const value = stats[i];

          if (key === "minutes") {
            player.minutes = parseMinutes(value);
          } else {
            const number = Number(value);
            player[key] = Number.isFinite(number) ? number : null;
          }
        }

        players.set(playerId, player);
      }
    }

    result.teams[teamCode] = [...players.values()].filter(player =>
      player.points !== null ||
      player.rebounds !== null ||
      player.assists !== null ||
      player.minutes !== null
    );
  }

  return result;
}

async function getEspnBoxscore(env, game) {
  const key = `espn:boxscore:${game.gameId}`;
  const cached = await cacheGet(env, key);

  if (cached) {
    return { boxscore: cached, cached: true };
  }

  const body = await fetchJSON(
    `${ESPN_SUMMARY}?event=${encodeURIComponent(game.gameId)}`
  );

  const parsed = parseEspnBoxscore(body, game);

  const playerCount = Object.values(parsed.teams)
    .reduce((sum, players) => sum + players.length, 0);

  if (!playerCount) {
    throw new Error("ESPN-Antwort enthält keine auslesbaren Spielerstatistiken.");
  }

  await cachePut(env, key, parsed, 2592000);

  return { boxscore: parsed, cached: false };
}

function selectGamesForPlayerStats(historicalGames) {
  const selected = new Map();
  const teams = new Set();

  for (const game of historicalGames) {
    teams.add(game.home);
    teams.add(game.away);
  }

  for (const team of teams) {
    const teamGames = historicalGames
      .filter(game => game.home === team || game.away === team)
      .sort((a, b) =>
        new Date(b.gameTimeUTC) - new Date(a.gameTimeUTC)
      )
      .slice(0, 10);

    for (const game of teamGames) {
      selected.set(game.gameId, game);
    }
  }

  return [...selected.values()];
}

function summarizePlayerStats(boxscores) {
  const byTeam = {};

  for (const boxscore of boxscores) {
    for (const [team, players] of Object.entries(boxscore.teams || {})) {
      for (const player of players) {
        if (!player.name) continue;

        const key = player.playerId || player.name;

        (byTeam[team] ||= {});
        const current = byTeam[team][key] || {
          playerId: player.playerId,
          name: player.name,
          team,
          games: []
        };

        current.games.push({
          gameId: boxscore.gameId,
          gameDate: boxscore.gameDate,
          points: player.points,
          rebounds: player.rebounds,
          assists: player.assists,
          minutes: player.minutes
        });

        byTeam[team][key] = current;
      }
    }
  }

  const output = {};

  for (const [team, players] of Object.entries(byTeam)) {
    output[team] = Object.values(players).map(player => {
      const games = player.games
        .sort((a, b) =>
          new Date(b.gameDate || 0) - new Date(a.gameDate || 0)
        );

      function average(lastGames, stat) {
        const values = lastGames
          .map(game => game[stat])
          .filter(value =>
            value !== null &&
            value !== undefined &&
            Number.isFinite(Number(value))
          )
          .map(Number);

        if (!values.length) return null;

        return Number(
          (values.reduce((sum, value) => sum + value, 0) / values.length)
            .toFixed(1)
        );
      }

      const last5 = games.slice(0, 5);
      const last10 = games.slice(0, 10);

      return {
        playerId: player.playerId,
        name: player.name,
        team,
        gamesAvailable: games.length,
        lastGameDate: games[0]?.gameDate || null,
        last5: {
          games: last5.length,
          points: average(last5, "points"),
          rebounds: average(last5, "rebounds"),
          assists: average(last5, "assists"),
          minutes: average(last5, "minutes")
        },
        last10: {
          games: last10.length,
          points: average(last10, "points"),
          rebounds: average(last10, "rebounds"),
          assists: average(last10, "assists"),
          minutes: average(last10, "minutes")
        }
      };
    }).sort((a, b) =>
      (b.last10.minutes || 0) - (a.last10.minutes || 0)
    );
  }

  return output;
}

async function getHistoricalPlayerStats(env, historicalGames) {
  const selectedGames = selectGamesForPlayerStats(historicalGames);
  const boxscores = [];
  const errors = [];

  let cacheHits = 0;
  let cacheMisses = 0;

  for (let i = 0; i < selectedGames.length; i += 5) {
    const batch = selectedGames.slice(i, i + 5);

    const results = await Promise.all(
      batch.map(async game => {
        try {
          const result = await getEspnBoxscore(env, game);

          if (result.cached) cacheHits++;
          else cacheMisses++;

          return result.boxscore;
        } catch (error) {
          errors.push({
            gameId: game.gameId,
            date: game.slateDate,
            message: error.message
          });

          return null;
        }
      })
    );

    for (const result of results) {
      if (result) boxscores.push(result);
    }
  }

  return {
    boxscores,
    playerStats: summarizePlayerStats(boxscores),
    requestedGames: selectedGames.length,
    boxscoresLoaded: boxscores.length,
    cacheHits,
    cacheMisses,
    errors
  };
}

// ---------------- MAIN DATA ----------------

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

    const prediction = calculateWinProbability(
      teamForms[game.home],
      teamForms[game.away]
    );

    game.predictionAvailable = prediction.available;

    if (prediction.available) {
      game.homeWinProbability = prediction.homeWinProbability;
      game.awayWinProbability = prediction.awayWinProbability;
      game.predictionSource = MODEL_VERSION;
      game.prediction = prediction;
    } else {
      game.homeWinProbability = null;
      game.awayWinProbability = null;
      game.predictionSource = prediction.reason;
      game.prediction = prediction;
    }
  }

  const playerHistory = await getHistoricalPlayerStats(
    env,
    history.games
  );

  if (playerHistory.errors.length) {
    errors.playerBoxscores = playerHistory.errors;
  }

  for (const game of games) {
    game.playerStats = {
      home: playerHistory.playerStats[game.home] || [],
      away: playerHistory.playerStats[game.away] || []
    };

    game.playerStatsAvailable =
      game.playerStats.home.length > 0 ||
      game.playerStats.away.length > 0;

    game.playerProjectionsAvailable = false;
  }

  games.sort((a, b) =>
    new Date(a.gameTimeUTC || 0) - new Date(b.gameTimeUTC || 0)
  );

  return json({
    source: "Statyx + ESPN + Cloudflare KV",
    scheduleSource,
    targetSlateDate: targetDate,
    timezone: "Europe/Berlin",
    switchTime: "09:00",
    updatedAt: new Date().toISOString(),
    games,
    injuries: injuryData.injuries,
    injuryRows,
    teamForms,
    playerStatsByTeam: playerHistory.playerStats,
    model: {
      name: MODEL_VERSION,
      experimental: true,
      factors: {
        last5Weight: 0.4,
        last10Weight: 0.6,
        homeAdvantagePoints: HOME_ADVANTAGE,
        probabilityScale: PROBABILITY_SCALE
      },
      injuriesIncluded: false,
      validated: false
    },
    historicalData: {
      source: "ESPN Scoreboard",
      lookbackDays: 30,
      completedGamesFound: history.games.length,
      cacheHits: history.cacheHits,
      cacheMisses: history.cacheMisses,
      teamsAnalyzed: Object.keys(teamForms).length
    },
    playerData: {
      source: "ESPN Boxscore",
      gamesRequested: playerHistory.requestedGames,
      boxscoresLoaded: playerHistory.boxscoresLoaded,
      teamsWithPlayerStats: Object.keys(playerHistory.playerStats).length,
      playersFound: Object.values(playerHistory.playerStats)
        .reduce((sum, players) => sum + players.length, 0),
      cacheHits: playerHistory.cacheHits,
      cacheMisses: playerHistory.cacheMisses,
      errors: playerHistory.errors.length
    },
    diagnostics: {
      gamesReceived: games.length,
      statyxScheduleRows: statyxRows.length,
      statyxGamesForTargetDate: statyxGames.length,
      espnGamesForTargetDate: espnGames.length,
      injuriesReceived: injuryRows.length,
      historicalErrors: history.errors.length,
      playerBoxscoreErrors: playerHistory.errors.length,
      errors
    },
    note: "Siegwahrscheinlichkeiten stammen aus einem experimentellen Modell auf Basis der letzten 5 und 10 Spiele sowie eines Heimvorteils. Verletzungen sind noch nicht in die Berechnung integriert. Das Modell ist noch nicht durch Backtesting validiert. Spielerwerte sind historische Statistiken und keine validierten Spielerprognosen."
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

    if (url.pathname === "/api/backtest") {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405);
      }

      try {
        return await handleBacktest(env);
      } catch (error) {
        return json({
          error: error.message,
          backtest: null
        }, 502);
      }
    }

    if (
      url.pathname === "/api/nba-data" ||
      url.pathname === "/.netlify/functions/nba-data"
    ) {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405);
      }

      try {
        return await handleData(env);
      } catch (error) {
        return json({
          error: error.message,
          games: [],
          source: "Statyx + ESPN + Cloudflare KV"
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
