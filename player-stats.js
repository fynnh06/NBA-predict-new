import {
  ESPN_SUMMARY,
  cacheGet,
  cachePut,
  fetchJSON,
  aliasCode
} from "./utils.js";

function parseMinutes(value) {
  if (typeof value === "number") return value;
  if (!value || typeof value !== "string") return 0;

  const parts = value.split(":").map(Number);
  if (parts.length === 2 && parts.every(Number.isFinite)) {
    return parts[0] + parts[1] / 60;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeStatName(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function parseEspnBoxscore(event) {
  const boxscore = event?.boxscore || {};
  const players = boxscore.players || [];

  const result = {};

  for (const teamGroup of players) {
    const team = teamGroup?.team || {};
    const teamCode = aliasCode(
      team.abbreviation || team.shortDisplayName || team.displayName
    );

    if (!teamCode) continue;

    const stats = teamGroup.statistics || [];
    const athletes = [];

    for (const statGroup of stats) {
      const labels = statGroup.labels || [];
      const names = statGroup.names || [];
      const keys = labels.length ? labels : names;
      const entries = statGroup.athletes || [];

      for (const entry of entries) {
        const athlete = entry.athlete || {};
        const values = entry.stats || [];

        const statMap = {};

        keys.forEach((key, index) => {
          statMap[normalizeStatName(key)] = values[index];
        });

        const get = (...candidates) => {
          for (const candidate of candidates) {
            const value = statMap[normalizeStatName(candidate)];
            if (value !== undefined) return value;
          }
          return null;
        };

        const points = Number(get("PTS", "Points")) || 0;
        const rebounds = Number(get("REB", "Rebounds")) || 0;
        const assists = Number(get("AST", "Assists")) || 0;
        const minutes = parseMinutes(get("MIN", "Minutes"));

        athletes.push({
          id: athlete.id || null,
          name: athlete.displayName || athlete.fullName || "Unknown",
          position: athlete.position?.abbreviation || null,
          starter: Boolean(entry.starter),
          minutes,
          points,
          rebounds,
          assists,
          steals: Number(get("STL", "Steals")) || 0,
          blocks: Number(get("BLK", "Blocks")) || 0,
          turnovers: Number(get("TO", "TOV", "Turnovers")) || 0,
          fieldGoals: get("FG", "Field Goals"),
          threePointers: get("3PT", "3PM", "Three Pointers"),
          freeThrows: get("FT", "Free Throws")
        });
      }
    }

    result[teamCode] = athletes;
  }

  return result;
}

async function getEspnBoxscore(env, eventId) {
  const cacheKey = `espn-boxscore-${eventId}`;
  const cached = await cacheGet(env, cacheKey);

  if (cached) return cached;

  const url = `${ESPN_SUMMARY}?event=${encodeURIComponent(eventId)}`;
  const data = await fetchJSON(url);

  const parsed = parseEspnBoxscore(data);
  await cachePut(env, cacheKey, parsed, 60 * 60 * 24 * 30);

  return parsed;
}

function selectGamesForPlayerStats(games, limit = 10) {
  return [...games]
    .filter(game => game && game.completed && game.eventId)
    .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")))
    .slice(0, limit);
}

function summarizePlayerStats(playerGames) {
  const totals = {
    games: playerGames.length,
    minutes: 0,
    points: 0,
    rebounds: 0,
    assists: 0,
    steals: 0,
    blocks: 0,
    turnovers: 0
  };

  for (const player of playerGames) {
    totals.minutes += Number(player.minutes) || 0;
    totals.points += Number(player.points) || 0;
    totals.rebounds += Number(player.rebounds) || 0;
    totals.assists += Number(player.assists) || 0;
    totals.steals += Number(player.steals) || 0;
    totals.blocks += Number(player.blocks) || 0;
    totals.turnovers += Number(player.turnovers) || 0;
  }

  const games = totals.games || 1;

  return {
    games: totals.games,
    minutes: Number((totals.minutes / games).toFixed(1)),
    points: Number((totals.points / games).toFixed(1)),
    rebounds: Number((totals.rebounds / games).toFixed(1)),
    assists: Number((totals.assists / games).toFixed(1)),
    steals: Number((totals.steals / games).toFixed(1)),
    blocks: Number((totals.blocks / games).toFixed(1)),
    turnovers: Number((totals.turnovers / games).toFixed(1))
  };
}

export async function getHistoricalPlayerStats(env, games) {
  const selectedGames = selectGamesForPlayerStats(games, 10);
  const playerGamesByTeam = {};

  for (const game of selectedGames) {
    try {
      const boxscores = await getEspnBoxscore(env, game.eventId);

      for (const [teamCode, players] of Object.entries(boxscores)) {
        if (!playerGamesByTeam[teamCode]) {
          playerGamesByTeam[teamCode] = {};
        }

        for (const player of players) {
          if (!player.id && !player.name) continue;

          const playerKey = player.id || player.name;

          if (!playerGamesByTeam[teamCode][playerKey]) {
            playerGamesByTeam[teamCode][playerKey] = {
              id: player.id,
              name: player.name,
              position: player.position,
              games: []
            };
          }

          playerGamesByTeam[teamCode][playerKey].games.push(player);
        }
      }
    } catch (error) {
      // Ein einzelnes fehlendes Boxscore darf die übrigen Daten nicht verhindern.
    }
  }

  const result = {};

  for (const [teamCode, players] of Object.entries(playerGamesByTeam)) {
    result[teamCode] = Object.values(players).map(player => {
      const last5 = player.games.slice(0, 5);
      const last10 = player.games.slice(0, 10);

      return {
        id: player.id,
        name: player.name,
        position: player.position,
        last5: summarizePlayerStats(last5),
        last10: summarizePlayerStats(last10)
      };
    });
  }

  return result;
}
