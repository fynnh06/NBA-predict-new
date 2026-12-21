import {
  MODEL_VERSION,
  HOME_ADVANTAGE,
  PROBABILITY_SCALE
} from "./utils.js";

// ---------------- TEAMFORM ----------------

export function calculateTeamForm(teamCode, historicalGames) {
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

    const won =
      Number(isHome ? first.score.home : first.score.away) >
      Number(isHome ? first.score.away : first.score.home);

    streak = {
      type: won ? "WIN" : "LOSS",
      count: 0
    };

    for (const game of teamGames) {
      const home = game.home === teamCode;

      const teamScore = Number(
        home ? game.score.home : game.score.away
      );

      const opponentScore = Number(
        home ? game.score.away : game.score.home
      );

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

      const own = Number(
        home ? game.score.home : game.score.away
      );

      const opponent = Number(
        home ? game.score.away : game.score.home
      );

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

// ---------------- SIEGPROGNOSE ----------------

export function calculateWinProbability(homeForm, awayForm) {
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

  const values = [
    homeLast5,
    homeLast10,
    awayLast5,
    awayLast10
  ];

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
    1 / (
      1 + Math.exp(-expectedHomeMargin / PROBABILITY_SCALE)
    );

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
