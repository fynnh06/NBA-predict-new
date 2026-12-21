
const STATYX_BASE = "https://api.statyx.io/v1";
const ESPN_SCOREBOARD = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard";
const ESPN_SUMMARY = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "no-store"
};

const MODEL_VERSION = "NBA Predict Experimental v1";
const ELO_START = 1500;
const ELO_K = 20;
const HOME_ELO_ADVANTAGE = 65;
const PROBABILITY_SCALE = 6.5;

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
    predictionSource: "Noch keine validierte Modellprognose verfügbar",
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

// ---------------- TEAM MODEL ----------------

function getTeamGames(team, games) {
  return games
    .filter(game => game.home === team || game.away === team)
    .sort((a, b) =>
      new Date(a.gameTimeUTC) - new Date(b.gameTimeUTC)
    );
}

function teamGameStats(team, game) {
  const home = game.home === team;

  return {
    pointsFor: Number(home ? game.score.home : game.score.away),
    pointsAgainst: Number(home ? game.score.away : game.score.home),
    won: Number(home ? game.score.home : game.score.away) >
      Number(home ? game.score.away : game.score.home)
  };
}

function expectedElo(homeRating, awayRating) {
  return 1 / (
    1 + Math.pow(10, -(
      homeRating + HOME_ELO_ADVANTAGE - awayRating
    ) / 400)
  );
}

function updateEloRatings(games) {
  const ratings = {};
  const timeline = [];

  const sorted = [...games].sort((a, b) =>
    new Date(a.gameTimeUTC) - new Date(b.gameTimeUTC)
  );

  for (const game of sorted) {
    if (!ratings[game.home]) ratings[game.home] = ELO_START;
    if (!ratings[game.away]) ratings[game.away] = ELO_START;

    const homeBefore = ratings[game.home];
    const awayBefore = ratings[game.away];

    const expectedHome = expectedElo(homeBefore, awayBefore);
    const homeWon = Number(game.score.home) > Number(game.score.away);
    const actualHome = homeWon ? 1 : 0;

    const margin = Math.abs(
      Number(game.score.home) - Number(game.score.away)
    );

    const marginMultiplier = Math.log(margin + 1) *
      (2.2 / (
        Math.abs(homeBefore - awayBefore) * 0.001 + 2.2
      ));

    const change = ELO_K * marginMultiplier *
      (actualHome - expectedHome);

    timeline.push({
      gameId: game.gameId,
      home: game.home,
      away: game.away,
      homeRatingBefore: homeBefore,
      awayRatingBefore: awayBefore,
      expectedHome,
      homeWon,
      ratingChange: change
    });

    ratings[game.home] = homeBefore + change;
    ratings[game.away] = awayBefore - change;
  }

  return { ratings, timeline };
}

function average(values) {
  const valid = values.filter(value =>
    Number.isFinite(value)
  );

  if (!valid.length) return null;

  return valid.reduce((sum, value) => sum + value, 0) /
    valid.length;
}

function getTeamProfile(team, priorGames, ratings, targetDate) {
  const games = getTeamGames(team, priorGames);
  const last5 = games.slice(-5);
  const last10 = games.slice(-10);

  const stats5 = last5.map(game => teamGameStats(team, game));
  const stats10 = last10.map(game => teamGameStats(team, game));

  const differential5 = average(
    stats5.map(x => x.pointsFor - x.pointsAgainst)
  );

  const differential10 = average(
    stats10.map(x => x.pointsFor - x.pointsAgainst)
  );

  const offense10 = average(stats10.map(x => x.pointsFor));
  const defense10 = average(stats10.map(x => x.pointsAgainst));

  const wins5 = stats5.filter(x => x.won).length;
  const wins10 = stats10.filter(x => x.won).length;

  let streak = 0;

  if (stats10.length) {
    const latestWon = stats10[stats10.length - 1].won;

    for (let i = stats10.length - 1; i >= 0; i--) {
      if (stats10[i].won !== latestWon) break;
      streak += latestWon ? 1 : -1;
    }
  }

  const lastGame = games[games.length - 1];
  let restDays = 3;

  if (lastGame?.gameTimeUTC && targetDate) {
    const days = (
      new Date(targetDate).getTime() -
      new Date(lastGame.gameTimeUTC).getTime()
    ) / 86400000;

    if (Number.isFinite(days)) {
      restDays = Math.max(0, Math.min(7, days));
    }
  }

  return {
    team,
    elo: ratings[team] ?? ELO_START,
    gamesPlayed: games.length,
    last5: {
      games: last5.length,
      wins: wins5,
      losses: last5.length - wins5,
      pointDifferential: differential5
    },
    last10: {
      games: last10.length,
      wins: wins10,
      losses: last10.length - wins10,
      pointDifferential: differential10,
      averagePointsFor: offense10,
      averagePointsAgainst: defense10
    },
    streak,
    restDays
  };
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function logisticProbability(margin) {
  return 1 / (
    1 + Math.exp(-margin / PROBABILITY_SCALE)
  );
}

function predictGame(game, priorGames, ratings, injuriesByTeam = {}) {
  const home = getTeamProfile(
    game.home,
    priorGames,
    ratings,
    game.gameTimeUTC
  );

  const away = getTeamProfile(
    game.away,
    priorGames,
    ratings,
    game.gameTimeUTC
  );

  // Faktor 1: Teamstärke – Elo-Differenz in ungefähre Punktwerte.
  const strength = (home.elo - away.elo) / 25;

  // Faktor 2: aktuelle Form – letzte 5 und letzte 10 Spiele.
  const form5 = (
    (home.last5.pointDifferential ?? 0) -
    (away.last5.pointDifferential ?? 0)
  ) * 0.5;

  const form10 = (
    (home.last10.pointDifferential ?? 0) -
    (away.last10.pointDifferential ?? 0)
  ) * 0.5;

  const form = form5 * 0.6 + form10 * 0.4;

  // Faktor 3: Verletzungen. Keine historische Verletzungsbewertung,
  // solange keine verlässlichen historischen Snapshots vorhanden sind.
  const injuryAdjustment = 0;

  // Faktor 4: Heimvorteil.
  const homeAdvantage = 2.5;

  // Faktor 5: Matchup aus Angriff und zugelassenen Punkten.
  const homeOffense = home.last10.averagePointsFor ?? 110;
  const awayOffense = away.last10.averagePointsFor ?? 110;
  const homeDefense = home.last10.averagePointsAgainst ?? 110;
  const awayDefense = away.last10.averagePointsAgainst ?? 110;

  const homeMatchup = (homeOffense + awayDefense) / 2;
  const awayMatchup = (awayOffense + homeDefense) / 2;
  const matchup = (homeMatchup - awayMatchup) * 0.5;

  // Faktor 6: Belastung / Erholung.
  const schedule = clamp(
    (home.restDays - away.restDays) * 0.35,
    -2.5,
    2.5
  );

  // Faktor 7: Momentum / Siegesserie.
  const momentum = clamp(
    (home.streak - away.streak) * 0.35,
    -2.5,
    2.5
  );

  // Ursprüngliche Modellgewichte.
  // Da historische Verletzungswerte fehlen, wird der Verletzungsfaktor
  // neutral gesetzt. Die übrigen aktiven Faktoren werden neu normiert.
  const activeWeightTotal = 0.23 + 0.18 + 0.10 + 0.14 + 0.08 + 0.09;

  const margin = (
    strength * 0.23 +
    form * 0.18 +
    injuryAdjustment * 0.18 +
    homeAdvantage * 0.10 +
    matchup * 0.14 +
    schedule * 0.08 +
    momentum * 0.09
  ) / activeWeightTotal;

  const homeProbability = logisticProbability(margin);
  const awayProbability = 1 - homeProbability;

  const projectedHome = clamp(
    (homeOffense + awayDefense) / 2,
    75,
    160
  );

  const projectedAway = clamp(
    (awayOffense + homeDefense) / 2,
    75,
    160
  );

  const projectedMargin = projectedHome - projectedAway;

  const adjustedHome = clamp(
    (projectedHome + projectedAway + margin * 0.35 + projectedMargin) / 2,
    75,
    160
  );

  const adjustedAway = clamp(
    (projectedHome + projectedAway + margin * 0.35 - projectedMargin) / 2,
    75,
    160
  );

  return {
    homeWinProbability: Number((homeProbability * 100).toFixed(1)),
    awayWinProbability: Number((awayProbability * 100).toFixed(1)),
    expectedScore: {
      home: Math.round(adjustedHome),
      away: Math.round(adjustedAway)
    },
    projectedMargin: Number(margin.toFixed(2)),
    factors: {
      teamStrength: Number(strength.toFixed(2)),
      recentForm: Number(form.toFixed(2)),
      injuries: {
        adjustment: 0,
        status: "Nicht historisch validiert; neutral behandelt"
      },
      homeAdvantage: homeAdvantage,
      matchup: Number(matchup.toFixed(2)),
      schedule: Number(schedule.toFixed(2)),
      momentum: Number(momentum.toFixed(2))
    },
    profiles: { home, away },
    model: MODEL_VERSION,
    experimental: true,
    predictionAvailable: true,
    validationStatus: "Noch nicht ausreichend validiert"
  };
}

// ---------------- WALK-FORWARD BACKTEST ----------------

function runBacktest(games) {
  const sorted = [...games]
    .filter(game =>
      game.completed &&
      Number.isFinite(Number(game.score.home)) &&
      Number.isFinite(Number(game.score.away))
    )
    .sort((a, b) =>
      new Date(a.gameTimeUTC) - new Date(b.gameTimeUTC)
    );

  const ratings = {};
  const priorGames = [];
  const results = [];

  let correct = 0;
  let brierTotal = 0;
  let logLossTotal = 0;

  for (const game of sorted) {
    if (!ratings[game.home]) ratings[game.home] = ELO_START;
    if (!ratings[game.away]) ratings[game.away] = ELO_START;

    // Nur Informationen aus Spielen vor diesem Spiel verwenden.
    const prediction = predictGame(
      game,
      priorGames,
      ratings,
      {}
    );

    const actualHomeWin =
      Number(game.score.home) > Number(game.score.away);

    const probability = prediction.homeWinProbability / 100;
    const actual = actualHomeWin ? 1 : 0;

    const predictedHomeWin = probability >= 0.5;
    const isCorrect = predictedHomeWin === actualHomeWin;

    if (isCorrect) correct++;

    brierTotal += Math.pow(probability - actual, 2);

    const safeProbability = clamp(
      probability,
      0.0001,
      0.9999
    );

    logLossTotal -= (
      actual * Math.log(safeProbability) +
      (1 - actual) * Math.log(1 - safeProbability)
    );

    results.push({
      gameId: game.gameId,
      date: game.slateDate,
      matchup: `${game.away} @ ${game.home}`,
      actualScore: {
        home: Number(game.score.home),
        away: Number(game.score.away)
      },
      actualWinner: actualHomeWin ? game.home : game.away,
      predictedHomeProbability: prediction.homeWinProbability,
      predictedWinner: predictedHomeWin ? game.home : game.away,
      correct: isCorrect
    });

    // Erst nach der Prognose das Ergebnis ins Modell aufnehmen.
    const expected = expectedElo(
      ratings[game.home],
      ratings[game.away]
    );

    const margin = Math.abs(
      Number(game.score.home) - Number(game.score.away)
    );

    const multiplier = Math.log(margin + 1) * (
      2.2 / (
        Math.abs(ratings[game.home] - ratings[game.away]) * 0.001 + 2.2
      )
    );

    const actualResult = actualHomeWin ? 1 : 0;
    const change = ELO_K * multiplier * (actualResult - expected);

    ratings[game.home] += change;
    ratings[game.away] -= change;

    priorGames.push(game);
  }

  const count = results.length;

  return {
    model: MODEL_VERSION,
    method: "Chronologisches Walk-forward-Backtesting",
    gamesTested: count,
    accuracy: count
      ? Number((correct / count * 100).toFixed(2))
      : null,
    correctPredictions: correct,
    incorrectPredictions: count - correct,
    brierScore: count
      ? Number((brierTotal / count).toFixed(4))
      : null,
    logLoss: count
      ? Number((logLossTotal / count).toFixed(4))
      : null,
    ratingSystem: {
      initialElo: ELO_START,
      kFactor: ELO_K,
      homeAdvantage: HOME_ELO_ADVANTAGE
    },
    limitations: [
      "Nur der verfügbare historische Zeitraum wird getestet.",
      "Historische Verletzungsinformationen sind nicht verfügbar und werden nicht rückwirkend verwendet.",
      "Die aktuellen Gewichte sind experimentell und noch nicht optimiert.",
      "Die Trefferquote allein bewertet keine Kalibrierung der Wahrscheinlichkeiten."
    ],
    results: results.slice(-50)
  };
}

// ---------------- MAIN DATA ----------------

async function loadCoreData(env, targetDate) {
  const errors = {};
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

  return {
    games,
    injuryRows,
    scheduleSource,
    statyxRows,
    statyxGames,
    espnGames,
    errors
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

  const targetDate = getTargetSlateDate();
  const core = await loadCoreData(env, targetDate);
  const games = core.games;
  const errors = core.errors;

  const injuryData = buildInjuryData(core.injuryRows, games);
  const history = await getHistoricalGames(env, targetDate);

  if (history.errors.length) {
    errors.historicalScoreboards = history.errors;
  }

  const teamForms = {};
  const eloResult = updateEloRatings(history.games);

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

    const prediction = predictGame(
      game,
      history.games,
      eloResult.ratings,
      injuryData.byTeam
    );

    game.homeWinProbability = prediction.homeWinProbability;
    game.awayWinProbability = prediction.awayWinProbability;
    game.expectedScore = prediction.expectedScore;
    game.predictionFactors = prediction.factors;
    game.teamProfiles = prediction.profiles;
    game.predictionAvailable = true;
    game.predictionSource = MODEL_VERSION;
    game.predictionExperimental = true;
    game.predictionValidationStatus = prediction.validationStatus;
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
    switchTime: "12:00",
    updatedAt: new Date().toISOString(),
    model: {
      name: MODEL_VERSION,
      status: "EXPERIMENTAL",
      factors: {
        teamStrength: 23,
        recentForm: 18,
        injuries: 18,
        homeAdvantage: 10,
        matchup: 14,
        schedule: 8,
        momentum: 9
      },
      injuryFactorActive: false,
      injuryFactorNote: "Neutral behandelt, da historische Verletzungs-Snapshots fehlen.",
      probabilityScale: PROBABILITY_SCALE,
      elo: {
        initial: ELO_START,
        kFactor: ELO_K,
        homeAdvantage: HOME_ELO_ADVANTAGE
      },
      validation: "Backtesting erforderlich"
    },
    games,
    injuries: injuryData.injuries,
    injuryRows: core.injuryRows,
    teamForms,
    playerStatsByTeam: playerHistory.playerStats,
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
      statyxScheduleRows: core.statyxRows.length,
      statyxGamesForTargetDate: core.statyxGames.length,
      espnGamesForTargetDate: core.espnGames.length,
      injuriesReceived: core.injuryRows.length,
      historicalErrors: history.errors.length,
      playerBoxscoreErrors: playerHistory.errors.length,
      errors
    },
    note: "Siegwahrscheinlichkeiten sind experimentell und noch nicht validiert. Spielerwerte sind historische Durchschnitte, keine individuellen Prognosen."
  });
}

async function handleBacktest(env) {
  if (!env.NBA_CACHE) {
    return json({
      error: "KV-Binding NBA_CACHE fehlt."
    }, 503);
  }

  const targetDate = getTargetSlateDate();
  const history = await getHistoricalGames(env, targetDate);
  const report = runBacktest(history.games);

  return json({
    ...report,
    historicalData: {
      gamesFound: history.games.length,
      lookbackDays: 30,
      cacheHits: history.cacheHits,
      cacheMisses: history.cacheMisses,
      errors: history.errors.length
    },
    generatedAt: new Date().toISOString()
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
        bigBallsData: false,
        model: MODEL_VERSION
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
          source: "Statyx + ESPN + Cloudflare KV"
        }, 502);
      }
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
          model: MODEL_VERSION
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
