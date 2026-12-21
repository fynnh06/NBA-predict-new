import {
  ESPN_SCOREBOARD,
  fetchJSON,
  cacheGet,
  cachePut,
  addDays,
  easternDate,
  aliasCode,
  scoreboardEvents
} from "./utils.js";

// ---------------- ESPN SPIELE NORMALISIEREN ----------------

export function espnGame(event) {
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

// ---------------- HISTORISCHE SPIELE ----------------

export async function getHistoricalScoreboard(env, date) {
  const key = `espn:scoreboard:${date}`;
  const cached = await cacheGet(env, key);

  if (cached) {
    return {
      events: cached,
      cached: true
    };
  }

  const compactDate = date.replace(/-/g, "");
  const url = `${ESPN_SCOREBOARD}?dates=${compactDate}&limit=100`;

  const body = await fetchJSON(url);
  const events = scoreboardEvents(body);

  await cachePut(env, key, events, 2592000);

  return {
    events,
    cached: false
  };
}

export async function getHistoricalGames(env, targetDate, lookbackDays = 30) {
  const allGames = [];
  const errors = [];

  let cacheHits = 0;
  let cacheMisses = 0;

  const dates = [];

  for (let i = 1; i <= lookbackDays; i++) {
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

          return {
            date,
            events: result.events
          };
        } catch (error) {
          errors.push({
            date,
            message: error.message
          });

          return {
            date,
            events: []
          };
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

// ---------------- STATYX SPIELE ----------------

export function statyxGame(g, index) {
  const homeName =
    g.home_team_name ||
    g.home?.name ||
    g.home_team?.name ||
    "";

  const awayName =
    g.visitor_team_name ||
    g.away_team_name ||
    g.away?.name ||
    g.away_team?.name ||
    "";

  if (!homeName || !awayName) return null;

  const homeCode = aliasCode(
    g.home_team_abbr ||
    g.home?.abbreviation ||
    g.home_team?.abbreviation
  );

  const awayCode = aliasCode(
    g.visitor_team_abbr ||
    g.away_team_abbr ||
    g.away?.abbreviation ||
    g.away_team?.abbreviation
  );

  const start =
    g.start_time ||
    g.game_date ||
    g.date ||
    g.scheduled_at ||
    null;

  const period = Number(g.period || 0);

  const hs =
    g.home_team_score ??
    g.home_score ??
    null;

  const as =
    g.visitor_team_score ??
    g.away_team_score ??
    g.away_score ??
    null;

  let status = "Geplant";

  if (g.status_text) {
    status = String(g.status_text);
  } else if (g.game_status_text) {
    status = String(g.game_status_text);
  } else if (
    g.status &&
    !/^\d{4}-\d\d-\d\dT/.test(String(g.status))
  ) {
    status = String(g.status);
  }

  if (period > 0) {
    status = `Live · ${period}. Viertel`;
  }

  return {
    gameId: String(
      g.game_id ||
      g.id ||
      `${awayCode}-${homeCode}-${start || index}`
    ),
    home: homeCode,
    away: awayCode,
    homeName,
    awayName,
    gameTimeUTC: start,
    slateDate: easternDate(g.game_date || start),
    gameStatusText: status,
    score: {
      home: hs,
      away: as
    },
    homeWinProbability: null,
    awayWinProbability: null,
    predictionAvailable: false,
    predictionSource: "Noch keine Modellprognose verfügbar",
    out: [],
    watch: [],
    match: [],
    players: [],
    playerStats: {
      home: [],
      away: []
    },
    playerProjectionsAvailable: false
  };
}

// ---------------- VERLETZUNGEN ----------------

export function normalizeInjuryStatus(value) {
  const status = String(value || "")
    .toUpperCase()
    .replace(/[_-]+/g, " ");

  if (/OUT|INACTIVE|INJURED RESERVE/.test(status)) return "OUT";
  if (/DOUBTFUL/.test(status)) return "DOUBTFUL";

  if (
    /QUESTIONABLE|DAY TO DAY|GTD/.test(status)
  ) {
    return "QUESTIONABLE";
  }

  if (/PROBABLE/.test(status)) return "PROBABLE";
  if (/AVAILABLE|ACTIVE/.test(status)) return "AVAILABLE";

  return status || "UNKNOWN";
}

export function buildInjuryData(injuryRows, games) {
  const injuries = {};
  const byTeam = {};

  for (const item of injuryRows) {
    const name =
      item.player_name ||
      item.full_name ||
      item.player?.name ||
      item.name;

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
          [
            "DOUBTFUL",
            "QUESTIONABLE",
            "PROBABLE"
          ].includes(x.status)
        )
        .map(x => `${x.name} (${x.status})`);

      return [
        code,
        out.join(", "),
        watch.join(", ")
      ];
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

  return {
    injuries,
    byTeam
  };
}
