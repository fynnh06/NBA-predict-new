import {
  CORS,
  json,
  rows,
  statyx,
  getTargetSlateDate,
  fetchJSON,
  ESPN_SCOREBOARD,
  scoreboardEvents,
  MODEL_VERSION,
  HOME_ADVANTAGE,
  PROBABILITY_SCALE
} from "./utils.js";

import {
  espnGame,
  statyxGame,
  buildInjuryData,
  getHistoricalGames
} from "./nba-data.js";

import {
  calculateTeamForm,
  calculateWinProbability
} from "./team-model.js";

import {
  getHistoricalPlayerStats
} from "./player-stats.js";

import {
  handleBacktest
} from "./backtest.js";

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
      espnGames.map(game => [
        `${game.away}|${game.home}`,
        game
      ])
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

  const history = await getHistoricalGames(env, targetDate, 30);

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
    new Date(a.gameTimeUTC || 0) -
    new Date(b.gameTimeUTC || 0)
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

// ---------------- WORKER ROUTES ----------------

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
          const body = await statyx(
            path,
            env.STATYX_API_KEY
          );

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
