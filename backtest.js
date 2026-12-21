import { json } from "./utils.js";
import { getHistoricalGames } from "./nba-data.js";
import {
  calculateTeamForm,
  calculateWinProbability
} from "./team-model.js";

function actualHomeWin(game) {
  return Number(game.homeScore) > Number(game.awayScore);
}

function calculateBrierScore(predictions) {
  if (!predictions.length) return null;

  const total = predictions.reduce((sum, prediction) => {
    const actual = prediction.actualHomeWin ? 1 : 0;
    return sum + Math.pow(prediction.homeProbability / 100 - actual, 2);
  }, 0);

  return Number((total / predictions.length).toFixed(4));
}

function calculateLogLoss(predictions) {
  if (!predictions.length) return null;

  const epsilon = 0.000001;

  const total = predictions.reduce((sum, prediction) => {
    const actual = prediction.actualHomeWin ? 1 : 0;
    const probability = Math.min(
      1 - epsilon,
      Math.max(epsilon, prediction.homeProbability / 100)
    );

    return sum - (
      actual * Math.log(probability) +
      (1 - actual) * Math.log(1 - probability)
    );
  }, 0);

  return Number((total / predictions.length).toFixed(4));
}

function buildCalibration(predictions) {
  const buckets = [
    { label: "50–59%", min: 50, max: 60 },
    { label: "60–69%", min: 60, max: 70 },
    { label: "70–79%", min: 70, max: 80 },
    { label: "80–89%", min: 80, max: 90 },
    { label: "90–100%", min: 90, max: 101 }
  ];

  return buckets.map(bucket => {
    const entries = predictions.filter(prediction =>
      prediction.homeProbability >= bucket.min &&
      prediction.homeProbability < bucket.max
    );

    const homeWins = entries.filter(
      prediction => prediction.actualHomeWin
    ).length;

    return {
      range: bucket.label,
      games: entries.length,
      predictedAverage: entries.length
        ? Number((
            entries.reduce(
              (sum, prediction) => sum + prediction.homeProbability,
              0
            ) / entries.length
          ).toFixed(1))
        : null,
      actualHomeWinRate: entries.length
        ? Number((homeWins / entries.length * 100).toFixed(1))
        : null
    };
  });
}

function makePrediction(game, previousGames) {
  const homeGames = previousGames.filter(
    previous =>
      previous.homeTeam === game.homeTeam ||
      previous.awayTeam === game.homeTeam
  );

  const awayGames = previousGames.filter(
    previous =>
      previous.homeTeam === game.awayTeam ||
      previous.awayTeam === game.awayTeam
  );

  const homeForm = calculateTeamForm(homeGames, game.homeTeam);
  const awayForm = calculateTeamForm(awayGames, game.awayTeam);

  const probability = calculateWinProbability(
    homeForm,
    awayForm,
    true
  );

  if (
    !probability ||
    probability.homeProbability == null ||
    probability.awayProbability == null
  ) {
    return null;
  }

  return {
    date: game.date,
    homeTeam: game.homeTeam,
    awayTeam: game.awayTeam,
    homeProbability: probability.homeProbability,
    awayProbability: probability.awayProbability,
    actualHomeWin: actualHomeWin(game),
    predictedWinner:
      probability.homeProbability >= 50
        ? game.homeTeam
        : game.awayTeam,
    actualWinner: actualHomeWin(game)
      ? game.homeTeam
      : game.awayTeam
  };
}

export async function calculateBacktest(env, lookbackDays = 30) {
  const games = await getHistoricalGames(
    env,
    undefined,
    lookbackDays
  );

  const completedGames = games
    .filter(game =>
      game.completed &&
      game.homeScore != null &&
      game.awayScore != null &&
      game.homeTeam &&
      game.awayTeam
    )
    .sort((a, b) =>
      String(a.date || "").localeCompare(String(b.date || ""))
    );

  const predictions = [];
  let skippedGames = 0;

  for (const game of completedGames) {
    const gameDate = new Date(game.date).getTime();

    const previousGames = completedGames.filter(previous => {
      if (previous === game) return false;

      const previousDate = new Date(previous.date).getTime();

      return (
        Number.isFinite(previousDate) &&
        Number.isFinite(gameDate) &&
        previousDate < gameDate
      );
    });

    const prediction = makePrediction(game, previousGames);

    if (!prediction) {
      skippedGames++;
      continue;
    }

    predictions.push(prediction);
  }

  const correct = predictions.filter(
    prediction => prediction.predictedWinner === prediction.actualWinner
  ).length;

  const accuracy = predictions.length
    ? Number((correct / predictions.length * 100).toFixed(2))
    : null;

  const baselinePredictions = predictions.map(prediction => ({
    ...prediction,
    homeProbability: 50
  }));

  return {
    model: "NBA Predict Experimental v1",
    lookbackDays,
    totalHistoricalGames: completedGames.length,
    evaluatedGames: predictions.length,
    skippedGames,
    correct,
    incorrect: predictions.length - correct,
    accuracy,
    brierScore: calculateBrierScore(predictions),
    baselineBrierScore: calculateBrierScore(baselinePredictions),
    logLoss: calculateLogLoss(predictions),
    baselineLogLoss: calculateLogLoss(baselinePredictions),
    calibration: buildCalibration(predictions),
    recentPredictions: predictions.slice(-20).reverse()
  };
}

export async function handleBacktest(request, env) {
  try {
    const url = new URL(request.url);
    const requestedDays = Number(url.searchParams.get("days")) || 30;
    const lookbackDays = Math.min(90, Math.max(7, requestedDays));

    const result = await calculateBacktest(env, lookbackDays);

    return json({
      success: true,
      ...result
    });
  } catch (error) {
    return json({
      success: false,
      error: error?.message || "Backtest failed"
    }, 500);
  }
}
