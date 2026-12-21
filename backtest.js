import { json, MODEL_VERSION, HOME_ADVANTAGE, PROBABILITY_SCALE, getTargetSlateDate } from "./utils.js";
import { getHistoricalGames } from "./nba-data.js";
import {
  calculateTeamForm,
  calculateWinProbability
} from "./team-model.js";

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

export async function handleBacktest(env) {
  if (!env.NBA_CACHE) {
    return json({
      error: "KV-Binding NBA_CACHE fehlt."
    }, 503);
  }

  const targetDate = getTargetSlateDate();
  const history = await getHistoricalGames(env, targetDate, 30);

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
