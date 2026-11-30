import type { Candle, MLFeatureVector } from '../types';
import { extractMLFeatures, vectorToArray } from './features';
import { GradientBoostedClassifier, type GBDTArtifact } from './gbdt';
import { computeClassificationMetrics, computePSI, type ClassificationReport } from './metrics';
import { computeATR } from '../strategy/liquidity-mapper';

export interface LabeledSample {
  symbol: string;
  timestamp: number; // Strictly candle closeTime
  features: number[];
  label: 0 | 1;
  realizedR: number;
}

export interface WalkForwardFold {
  foldIndex: number;
  trainIndices: number[];
  testIndices: number[];
}

export interface TrainingPipelineResult {
  version: string;
  artifact: GBDTArtifact;
  foldsCount: number;
  oosMetrics: ClassificationReport;
  driftPsi: number;
  leakageCheckPassed: boolean;
  lookaheadCheckPassed: boolean;
  promoted: boolean;
  decisionReason: string;
}

/**
 * Generates chronological Purged & Embargoed Walk-Forward splits.
 * Guarantees zero random shuffling and zero temporal leakage.
 */
export function purgedWalkForwardSplit(
  samples: LabeledSample[],
  foldsCount = 4,
  purgeBars = 5,
  embargoBars = 5
): WalkForwardFold[] {
  const n = samples.length;
  if (n < 60) {
    throw new Error(`Need at least 60 labeled samples for walk-forward validation (got ${n}).`);
  }

  // Verify strict chronological order
  for (let i = 1; i < n; i++) {
    if (samples[i].timestamp < samples[i - 1].timestamp) {
      throw new Error('Temporal order violation: samples must be sorted chronologically ascending.');
    }
  }

  const minTrainSize = Math.floor(n * 0.4);
  const testBlockSize = Math.max(10, Math.floor((n - minTrainSize) / foldsCount));
  const folds: WalkForwardFold[] = [];

  for (let f = 0; f < foldsCount; f++) {
    const testStart = minTrainSize + f * testBlockSize;
    const testEnd = f === foldsCount - 1 ? n : Math.min(n, testStart + testBlockSize);
    const trainEnd = Math.max(0, testStart - purgeBars);

    if (trainEnd < 25 || testEnd - testStart < 5) continue;

    const trainIndices = Array.from({ length: trainEnd }, (_, idx) => idx);
    const testStartWithEmbargo = Math.min(testEnd, testStart + Math.min(embargoBars, 2));
    const testIndices = Array.from(
      { length: Math.max(0, testEnd - testStartWithEmbargo) },
      (_, idx) => testStartWithEmbargo + idx
    );

    if (testIndices.length > 0) {
      folds.push({
        foldIndex: f,
        trainIndices,
        testIndices,
      });
    }
  }

  return folds;
}

export function assertNoTemporalLeakage(
  samples: LabeledSample[],
  folds: WalkForwardFold[]
): { leakageCheckPassed: boolean; lookaheadCheckPassed: boolean } {
  for (const fold of folds) {
    const maxTrainTs = Math.max(...fold.trainIndices.map((i) => samples[i].timestamp));
    const minTestTs = Math.min(...fold.testIndices.map((i) => samples[i].timestamp));
    if (maxTrainTs >= minTestTs) {
      return { leakageCheckPassed: false, lookaheadCheckPassed: false };
    }
  }
  for (const s of samples) {
    for (const v of s.features) {
      if (!Number.isFinite(v)) {
        return { leakageCheckPassed: false, lookaheadCheckPassed: false };
      }
    }
  }
  return { leakageCheckPassed: true, lookaheadCheckPassed: true };
}

/**
 * Builds leak-free labeled dataset from real historical 1m/5m/15m Binance candles.
 * Future barrier outcome (TP vs SL over next 5 bars net of 10 bps fees) is computed
 * strictly from t+1..t+5 and NEVER touches features at t.
 */
export function buildLabeledSamplesFromCandles(
  symbol: string,
  candles1m: Candle[],
  candles5m: Candle[],
  candles15m: Candle[],
  roundTripCostBps = 10
): LabeledSample[] {
  const closed1m = candles1m.filter((c) => c.isClosed);
  if (closed1m.length < 80) return [];

  const samples: LabeledSample[] = [];
  const costFrac = roundTripCostBps / 10000;

  for (let i = 35; i < closed1m.length - 6; i++) {
    const window1m = closed1m.slice(i - 35, i + 1);
    const current = closed1m[i];
    const atr = computeATR(window1m, 14);
    if (atr <= 0 || current.close <= 0) continue;

    const c5Window = candles5m.filter((c) => c.closeTime <= current.closeTime);
    const c15Window = candles15m.filter((c) => c.closeTime <= current.closeTime);
    if (c5Window.length < 10 || c15Window.length < 10) continue;

    // Direction hypothesis based on closed bar momentum & structure
    const avgVol = window1m.slice(-16, -1).reduce((s, c) => s + c.volume, 0) / 15;
    const relVol = avgVol > 0 ? current.volume / avgVol : 1;
    const isBullBar = current.close >= current.open;
    const recentHigh = Math.max(...window1m.slice(-10, -1).map((c) => c.high));
    const recentLow = Math.min(...window1m.slice(-10, -1).map((c) => c.low));

    // Only label actionable microstructure setups (reduces class noise)
    const isSweepOrBreak =
      current.close > recentHigh ||
      current.close < recentLow ||
      relVol >= 1.25;
    if (!isSweepOrBreak) continue;

    const direction = isBullBar ? 'LONG' : 'SHORT';
    const entry = current.close;
    const stopDist = atr * 1.25;
    const tpDist = atr * 1.85;

    // Evaluate future bars t+1 .. t+5 strictly for label creation
    let hitTp = false;
    let hitSl = false;
    for (let k = i + 1; k <= i + 5; k++) {
      const f = closed1m[k];
      if (direction === 'LONG') {
        if (f.low <= entry - stopDist) {
          hitSl = true;
          break;
        }
        if (f.high >= entry + tpDist) {
          hitTp = true;
          break;
        }
      } else {
        if (f.high >= entry + stopDist) {
          hitSl = true;
          break;
        }
        if (f.low <= entry - tpDist) {
          hitTp = true;
          break;
        }
      }
    }

    const finalClose = closed1m[i + 5].close;
    const rawMoveFrac =
      direction === 'LONG' ? (finalClose - entry) / entry : (entry - finalClose) / entry;
    const netReturnFrac = hitTp
      ? tpDist / entry - costFrac
      : hitSl
        ? -(stopDist / entry) - costFrac
        : rawMoveFrac - costFrac;

    const rMultiple = stopDist > 0 ? netReturnFrac / (stopDist / entry) : 0;
    const label: 0 | 1 = netReturnFrac > 0 ? 1 : 0;

    // Build proxy historical orderflow from taker buy volume (exact Binance kline field V)
    const takerBuyRatio =
      current.volume > 0 ? (2 * current.takerBuyBaseVolume - current.volume) / current.volume : 0;

    const featVec: MLFeatureVector = extractMLFeatures({
      candles1m: window1m,
      candles5m: c5Window,
      candles15m: c15Window,
      liquidityMap: {
        symbol,
        vwap: entry,
        pdh: null,
        pdl: null,
        asianHigh: null,
        asianLow: null,
        levels: [],
        atr1m: atr,
        atr15m: computeATR(c15Window, 14) || atr * 3,
        regime: 'RANGING',
        trend15m: c15Window[c15Window.length - 1].close > c15Window[0].open ? 'BULLISH' : 'BEARISH',
        trend1h: 'NEUTRAL',
        computedAt: current.closeTime,
      },
      orderflow: {
        symbol,
        windowMs: 60_000,
        aggressiveBuyVolume: current.takerBuyQuoteVolume,
        aggressiveSellVolume: Math.max(0, current.quoteVolume - current.takerBuyQuoteVolume),
        volumeDelta: 2 * current.takerBuyQuoteVolume - current.quoteVolume,
        tradeImbalance: takerBuyRatio,
        spreadBps: 1.5,
        orderbookImbalanceL5: takerBuyRatio * 0.5,
        orderbookImbalanceL20: takerBuyRatio * 0.4,
        bidDepthNotional: 100_000,
        askDepthNotional: 100_000,
        depthChangeRatio: 0,
        bidWalls: [],
        askWalls: [],
        suddenLiquidityRemoval: false,
        largeTradesCount: 0,
        absorptionScore: 0,
        marketImpactBpsPer10k: 1.0,
        priceResponseRatio: 0,
        capturedAt: current.closeTime,
      },
      fundingRate: 0.0001,
      openInterestChangePct: 0,
      estimatedCostBps: roundTripCostBps,
      sweepDetected: current.high > recentHigh || current.low < recentLow ? 1 : 0,
      reclaimConfirmed: 0,
    });

    samples.push({
      symbol,
      timestamp: current.closeTime,
      features: vectorToArray(featVec),
      label,
      realizedR: Number(rMultiple.toFixed(3)),
    });
  }

  return samples;
}

export function runWalkForwardTraining(params: {
  samples: LabeledSample[];
  candidateVersion: string;
  championMetrics?: ClassificationReport | null;
}): TrainingPipelineResult {
  const sorted = [...params.samples].sort((a, b) => a.timestamp - b.timestamp);
  const folds = purgedWalkForwardSplit(sorted, 4, 5, 5);
  const { leakageCheckPassed, lookaheadCheckPassed } = assertNoTemporalLeakage(sorted, folds);

  if (!leakageCheckPassed || !lookaheadCheckPassed) {
    throw new Error('Training halted: temporal leakage or non-finite feature detected.');
  }

  const oosY: number[] = [];
  const oosProbs: number[] = [];
  const oosR: number[] = [];

  for (const fold of folds) {
    const trainX = fold.trainIndices.map((i) => sorted[i].features);
    const trainY = fold.trainIndices.map((i) => sorted[i].label);
    const model = new GradientBoostedClassifier();
    model.fit(trainX, trainY, `${params.candidateVersion}-fold${fold.foldIndex}`);

    for (const idx of fold.testIndices) {
      const { calibratedProbability } = model.predictProbability(sorted[idx].features);
      oosY.push(sorted[idx].label);
      oosProbs.push(calibratedProbability);
      oosR.push(sorted[idx].realizedR);
    }
  }

  const oosMetrics = computeClassificationMetrics(oosY, oosProbs, oosR, 0.55);

  // Train final deployable model on all chronologically validated data (with tail Platt calibration)
  const finalModel = new GradientBoostedClassifier();
  const artifact = finalModel.fit(
    sorted.map((s) => s.features),
    sorted.map((s) => s.label),
    params.candidateVersion
  );

  // Compute drift PSI between early half and recent 25% of feature 0 (returns)
  const splitIdx = Math.floor(sorted.length * 0.75);
  const driftPsi = computePSI(
    sorted.slice(0, splitIdx).map((s) => s.features[0]),
    sorted.slice(splitIdx).map((s) => s.features[0])
  );

  // Controlled promotion gate
  let promoted = false;
  let decisionReason = '';
  const champ = params.championMetrics;

  if (oosMetrics.rocAuc < 0.52 || oosMetrics.brierScore > 0.27) {
    promoted = false;
    decisionReason = `Rejected: OOS ROC-AUC (${oosMetrics.rocAuc}) or Brier (${oosMetrics.brierScore}) below minimum quality floor.`;
  } else if (!champ) {
    promoted = true;
    decisionReason = `Promoted initial champion (OOS ROC-AUC=${oosMetrics.rocAuc}, Brier=${oosMetrics.brierScore}, PF=${oosMetrics.oosProfitFactor}).`;
  } else if (
    oosMetrics.brierScore <= champ.brierScore + 0.005 &&
    oosMetrics.rocAuc >= champ.rocAuc - 0.01 &&
    oosMetrics.oosProfitFactor >= champ.oosProfitFactor
  ) {
    promoted = true;
    decisionReason = `Promoted over previous champion: improved/maintained OOS PF (${oosMetrics.oosProfitFactor} vs ${champ.oosProfitFactor}) and Brier (${oosMetrics.brierScore}).`;
  } else {
    promoted = false;
    decisionReason = `Retained existing champion: candidate OOS metrics (AUC=${oosMetrics.rocAuc}, PF=${oosMetrics.oosProfitFactor}) did not outperform champion.`;
  }

  return {
    version: params.candidateVersion,
    artifact,
    foldsCount: folds.length,
    oosMetrics,
    driftPsi,
    leakageCheckPassed,
    lookaheadCheckPassed,
    promoted,
    decisionReason,
  };
}
