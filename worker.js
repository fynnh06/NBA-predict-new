import {
  ESPN_SUMMARY,
  cacheGet,
  cachePut,
  fetchJSON,
  aliasCode
} from "./utils.js";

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
        const playerId = String(
          athlete.id || athlete.displayName || ""
        );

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
    throw new Error(
      "ESPN-Antwort enthält keine auslesbaren Spielerstatistiken."
    );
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
      const games = player.games.sort((a, b) =>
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

export async function getHistoricalPlayerStats(env, historicalGames) {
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
