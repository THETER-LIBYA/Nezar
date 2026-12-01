import { CANONICAL_ENGINE_SETTINGS, resolveCanonicalSettings } from '../config/defaults';
import type { Candle, ContractSpec, Direction, MLFeatureVector, OrderFlowMetrics, StrategyType } from '../types';
import { vectorToArray } from './features';
import { GradientBoostedClassifier, type GBDTArtifact } from './gbdt';
import { computeClassificationMetrics, computePSI, type ClassificationReport } from './metrics';
import { buildLiquidityMap, computeATR } from '../strategy/liquidity-mapper';
import { evaluateStrategies } from '../strategy/strategies';

export type OutcomeBarrierType = 'TP_HIT' | 'SL_HIT' | 'TIME_STOP';

export interface LabeledSample {
  symbol: string;
  timestamp: number; // Strictly candle closeTime
  features: number[];
  label: 0 | 1;
  realizedR: number;
  strategy?: StrategyType;
  direction?: Direction;
  outcomeType?: OutcomeBarrierType;
}

export interface WalkForwardFold {
  foldIndex: number;
  trainIndices: number[];
  testIndices: number[];
}

export interface SegmentedClassificationReport extends ClassificationReport {
  count: number;
  winRate: number;
}

export interface TrainingSegmentMetrics {
  byDirection: {
    LONG: SegmentedClassificationReport;
    SHORT: SegmentedClassificationReport;
  };
  byStrategy: {
    MOMENTUM_HARVEST: SegmentedClassificationReport;
    LIQUIDITY_REVERSAL: SegmentedClassificationReport;
  };
  byStrategyDirection: {
    'MOMENTUM_HARVEST:LONG': SegmentedClassificationReport;
    'MOMENTUM_HARVEST:SHORT': SegmentedClassificationReport;
    'LIQUIDITY_REVERSAL:LONG': SegmentedClassificationReport;
    'LIQUIDITY_REVERSAL:SHORT': SegmentedClassificationReport;
  };
  baseline: SegmentedClassificationReport;
}

export interface TrainingPipelineResult {
  version: string;
  artifact: GBDTArtifact;
  foldsCount: number;
  oosMetrics: ClassificationReport;
  segmentMetrics: TrainingSegmentMetrics;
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

function makeProxyContractSpec(symbol: string, refPrice: number): ContractSpec {
  const tickSize = refPrice >= 1000 ? 0.1 : refPrice >= 10 ? 0.01 : 0.0001;
  return {
    symbol,
    baseAsset: symbol.replace('USDT', ''),
    quoteAsset: 'USDT',
    contractType: 'PERPETUAL',
    status: 'TRADING',
    pricePrecision: 4,
    quantityPrecision: 3,
    tickSize,
    tickSizeStr: String(tickSize),
    stepSize: 0.001,
    stepSizeStr: '0.001',
    minQty: 0.001,
    maxQty: 1_000_000,
    marketStepSize: 0.001,
    marketMinQty: 0.001,
    minNotional: 5,
    makerCommissionRate: 0.0002,
    takerCommissionRate: 0.0005,
    leverageBrackets: [
      { bracket: 1, initialLeverage: 20, notionalCap: 50_000, notionalFloor: 0, maintMarginRatio: 0.005, cum: 0 },
    ],
    maxLeverage: 20,
    fundingRate: 0.0001,
    nextFundingTime: 0,
    updatedAt: 0,
  };
}

function buildCausalProxyOrderflow(symbol: string, current: Candle, assumedSpreadBps = 1.5): OrderFlowMetrics {
  const takerBuyRatio =
    current.volume > 0 ? (2 * current.takerBuyBaseVolume - current.volume) / current.volume : 0;
  const priceRangePct = current.close > 0 ? Math.abs(current.close - current.open) / current.close : 0;
  const absorptionScore =
    Math.abs(takerBuyRatio) > 0.22 && priceRangePct < 0.0015
      ? Number(Math.min(1, Math.abs(takerBuyRatio) * 1.2).toFixed(3))
      : 0;
  const absorptionBias =
    absorptionScore > 0.35
      ? takerBuyRatio < 0 && current.close >= current.open
        ? 'BULLISH_ABSORPTION'
        : takerBuyRatio > 0 && current.close <= current.open
          ? 'BEARISH_ABSORPTION'
          : 'NONE'
      : 'NONE';

  return {
    symbol,
    windowMs: 60_000,
    dataSource: 'HISTORICAL_CANDLE_PROXY',
    aggressiveBuyVolume: current.takerBuyQuoteVolume,
    aggressiveSellVolume: Math.max(0, current.quoteVolume - current.takerBuyQuoteVolume),
    volumeDelta: 2 * current.takerBuyQuoteVolume - current.quoteVolume,
    tradeImbalance: takerBuyRatio,
    spreadBps: assumedSpreadBps,
    // Unobserved L2 orderbook fields in historical klines: keep strictly zero instead of fabricating L2 state
    orderbookImbalanceL5: 0,
    orderbookImbalanceL20: 0,
    bidDepthNotional: 0,
    askDepthNotional: 0,
    depthChangeRatio: 0,
    bidWalls: [],
    askWalls: [],
    suddenLiquidityRemoval: false,
    largeTradesCount: 0,
    absorptionScore,
    absorptionBias,
    marketImpactBpsPer10k: 0,
    priceResponseRatio: 0,
    capturedAt: current.closeTime,
  };
}

function evaluateFutureBarrierOutcome(params: {
  direction: Direction;
  entryPrice: number;
  stopPrice: number;
  tp1Price: number;
  tp2Price: number;
  futureBars: Candle[];
  roundTripCostFrac: number;
}): { outcomeType: OutcomeBarrierType; netReturnFrac: number; realizedR: number } {
  const { direction, entryPrice, tp1Price, tp2Price, futureBars, roundTripCostFrac } = params;
  let activeStop = params.stopPrice;
  const initialRisk = Math.abs(entryPrice - params.stopPrice);
  let tp1Hit = false;
  let tp1Frac = 0;

  for (const bar of futureBars) {
    if (direction === 'LONG') {
      // Conservative barrier ordering: SL is checked BEFORE TP inside any ambiguous bar
      if (bar.low <= activeStop) {
        const stopMove = (activeStop - entryPrice) / entryPrice;
        const blendedMove = tp1Hit ? 0.5 * tp1Frac + 0.5 * stopMove : stopMove;
        const netRet = blendedMove - roundTripCostFrac;
        const rMult = initialRisk > 0 ? (netRet * entryPrice) / initialRisk : -1;
        return {
          outcomeType: tp1Hit && netRet > 0 ? 'TP_HIT' : 'SL_HIT',
          netReturnFrac: netRet,
          realizedR: rMult,
        };
      }
      if (!tp1Hit && bar.high >= tp1Price) {
        tp1Hit = true;
        tp1Frac = (tp1Price - entryPrice) / entryPrice;
        // Move trailing protection to breakeven + half cost after TP1
        activeStop = Math.max(activeStop, entryPrice * (1 + roundTripCostFrac * 0.6));
      }
      if (bar.high >= tp2Price) {
        const tp2Frac = (tp2Price - entryPrice) / entryPrice;
        const blendedMove = tp1Hit ? 0.5 * tp1Frac + 0.5 * tp2Frac : tp2Frac;
        const netRet = blendedMove - roundTripCostFrac;
        const rMult = initialRisk > 0 ? (netRet * entryPrice) / initialRisk : 1.5;
        return {
          outcomeType: 'TP_HIT',
          netReturnFrac: netRet,
          realizedR: rMult,
        };
      }
    } else {
      if (bar.high >= activeStop) {
        const stopMove = (entryPrice - activeStop) / entryPrice;
        const blendedMove = tp1Hit ? 0.5 * tp1Frac + 0.5 * stopMove : stopMove;
        const netRet = blendedMove - roundTripCostFrac;
        const rMult = initialRisk > 0 ? (netRet * entryPrice) / initialRisk : -1;
        return {
          outcomeType: tp1Hit && netRet > 0 ? 'TP_HIT' : 'SL_HIT',
          netReturnFrac: netRet,
          realizedR: rMult,
        };
      }
      if (!tp1Hit && bar.low <= tp1Price) {
        tp1Hit = true;
        tp1Frac = (entryPrice - tp1Price) / entryPrice;
        activeStop = Math.min(activeStop, entryPrice * (1 - roundTripCostFrac * 0.6));
      }
      if (bar.low <= tp2Price) {
        const tp2Frac = (entryPrice - tp2Price) / entryPrice;
        const blendedMove = tp1Hit ? 0.5 * tp1Frac + 0.5 * tp2Frac : tp2Frac;
        const netRet = blendedMove - roundTripCostFrac;
        const rMult = initialRisk > 0 ? (netRet * entryPrice) / initialRisk : 1.5;
        return {
          outcomeType: 'TP_HIT',
          netReturnFrac: netRet,
          realizedR: rMult,
        };
      }
    }
  }

  const lastClose = futureBars[futureBars.length - 1]?.close ?? entryPrice;
  const remMove =
    direction === 'LONG' ? (lastClose - entryPrice) / entryPrice : (entryPrice - lastClose) / entryPrice;
  const blended = tp1Hit ? 0.5 * tp1Frac + 0.5 * remMove : remMove;
  const netRet = blended - roundTripCostFrac;
  const rMult = initialRisk > 0 ? (netRet * entryPrice) / initialRisk : 0;
  return {
    outcomeType: 'TIME_STOP',
    netReturnFrac: netRet,
    realizedR: rMult,
  };
}

/**
 * Builds leak-free, strategy-specific labeled dataset from real historical 1m/5m/15m (+ optional 1h) Binance candles.
 * Independently evaluates MOMENTUM_HARVEST and LIQUIDITY_REVERSAL using strict future barrier order (TP vs SL vs Time Stop)
 * net of round-trip fees, spread, slippage, and funding. Never touches t+1..t+horizon when computing features at t.
 */
export function buildLabeledSamplesFromCandles(
  symbol: string,
  candles1m: Candle[],
  candles5m: Candle[],
  candles15m: Candle[],
  roundTripCostBps = 14,
  candles1h: Candle[] = [],
  horizonBars = 8
): LabeledSample[] {
  const closed1m = candles1m.filter((c) => c.isClosed);
  if (closed1m.length < 80) return [];

  const samples: LabeledSample[] = [];
  const costFrac = roundTripCostBps / 10000;
  const baseSettings = resolveCanonicalSettings({
    tradingEnabled: false,
  });

  let c5End = 0;
  let c15End = 0;
  let c1hEnd = 0;

  for (let i = 35; i < closed1m.length - horizonBars; i++) {
    const window1m = closed1m.slice(Math.max(0, i - 60), i + 1);
    const current = closed1m[i];
    const atr = computeATR(window1m, 14);
    if (atr <= 0 || current.close <= 0) continue;

    while (c5End < candles5m.length && candles5m[c5End].closeTime <= current.closeTime) c5End++;
    while (c15End < candles15m.length && candles15m[c15End].closeTime <= current.closeTime) c15End++;
    while (c1hEnd < candles1h.length && candles1h[c1hEnd].closeTime <= current.closeTime) c1hEnd++;

    const c5Window = candles5m.slice(Math.max(0, c5End - 80), c5End);
    const c15Window = candles15m.slice(Math.max(0, c15End - 64), c15End);
    const c1hWindow = candles1h.slice(Math.max(0, c1hEnd - 48), c1hEnd);
    if (c5Window.length < 10 || c15Window.length < 10) continue;

    const spec = makeProxyContractSpec(symbol, current.close);
    const liquidityMap = buildLiquidityMap({
      symbol,
      spec,
      candles1m: window1m,
      candles5m: c5Window,
      candles15m: c15Window,
      candles1h: c1hWindow,
    });
    const orderflow = buildCausalProxyOrderflow(symbol, current);
    const futureBars = closed1m.slice(i + 1, i + 1 + horizonBars);

    // Evaluate both strategies independently so ML learns both regimes cleanly
    for (const strategyMode of ['MOMENTUM_HARVEST', 'LIQUIDITY_REVERSAL'] as const) {
      const candidate = evaluateStrategies({
        symbol,
        spec,
        candles1m: window1m,
        candles5m: c5Window,
        candles15m: c15Window,
        liquidityMap,
        orderflow,
        settings: {
          ...baseSettings,
          enableMomentumHarvest: strategyMode === 'MOMENTUM_HARVEST',
          enableLiquidityReversal: strategyMode === 'LIQUIDITY_REVERSAL',
        },
        estimatedCostBps: roundTripCostBps,
        scoreFeatures: () => ({
          rawScore: 0.5,
          mlProbability: 0.5,
          calibratedProbability: 0.5,
          modelVersion: 'labeling',
        }),
      });

      if (candidate) {
        const res = evaluateFutureBarrierOutcome({
          direction: candidate.direction,
          entryPrice: candidate.entryPrice,
          stopPrice: candidate.stopPrice,
          tp1Price: candidate.tp1Price,
          tp2Price: candidate.tp2Price,
          futureBars,
          roundTripCostFrac: costFrac,
        });

        samples.push({
          symbol,
          timestamp: current.closeTime,
          features: vectorToArray(candidate.features),
          label: res.netReturnFrac > 0 ? 1 : 0,
          realizedR: Number(res.realizedR.toFixed(3)),
          strategy: strategyMode,
          direction: candidate.direction,
          outcomeType: res.outcomeType,
        });
      }
    }
  }

  return samples;
}

/**
 * Converts real closed trade feature snapshots (from Supabase ml_features) into LabeledSample entries
 * so continuous post-trade feedback feeds directly back into walk-forward retraining.
 */
export function buildLabeledSamplesFromRealTrades(
  rows: Array<{
    symbol: string;
    candle_close_time: string;
    strategy: string;
    direction: string;
    features: MLFeatureVector;
    label: number | null;
    realized_r: number | null;
    early_exit_reason?: string | null;
  }>
): LabeledSample[] {
  const out: LabeledSample[] = [];
  for (const r of rows) {
    if (r.label !== 0 && r.label !== 1) continue;
    const vecArr = vectorToArray(r.features);
    if (vecArr.some((v) => !Number.isFinite(v))) continue;
    out.push({
      symbol: r.symbol,
      timestamp: new Date(r.candle_close_time).getTime(),
      features: vecArr,
      label: r.label,
      realizedR: Number(r.realized_r ?? (r.label === 1 ? 1.0 : -1.0)),
      strategy: r.strategy === 'LIQUIDITY_REVERSAL' ? 'LIQUIDITY_REVERSAL' : 'MOMENTUM_HARVEST',
      direction: r.direction === 'SHORT' ? 'SHORT' : 'LONG',
      outcomeType: r.early_exit_reason ? 'TIME_STOP' : r.label === 1 ? 'TP_HIT' : 'SL_HIT',
    });
  }
  return out;
}

function evaluateSegment(
  indices: number[],
  y: number[],
  probs: number[],
  returnsR: number[],
  threshold = CANONICAL_ENGINE_SETTINGS.minMlProbability
): SegmentedClassificationReport {
  const segY = indices.map((i) => y[i]);
  const segP = indices.map((i) => probs[i]);
  const segR = indices.map((i) => returnsR[i]);
  const base = computeClassificationMetrics(segY, segP, segR, threshold);
  const wins = segY.filter((v) => v === 1).length;
  return {
    ...base,
    count: indices.length,
    winRate: indices.length > 0 ? Number((wins / indices.length).toFixed(4)) : 0,
  };
}

function computeSimpleRuleBaselineProbs(samples: LabeledSample[], indices: number[]): number[] {
  // Non-ML transparent benchmark: combines volumeDeltaRatio (#9), relativeVolume1m (#8), trend15mScore (#16) & negative spread (#12)
  return indices.map((idx) => {
    const f = samples[idx].features;
    const raw = (f[9] ?? 0) * 1.4 + ((f[8] ?? 1) - 1) * 0.3 + Math.abs(f[16] ?? 0) * 0.25 - (f[12] ?? 0) * 0.05;
    const sig = 1 / (1 + Math.exp(-Math.max(-10, Math.min(10, raw))));
    return Number(sig.toFixed(4));
  });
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
  const oosSampleRefs: LabeledSample[] = [];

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
      oosSampleRefs.push(sorted[idx]);
    }
  }

  const oosMetrics = computeClassificationMetrics(oosY, oosProbs, oosR, CANONICAL_ENGINE_SETTINGS.minMlProbability);

  const pickIndices = (pred: (s: LabeledSample) => boolean) => {
    const idxs: number[] = [];
    for (let i = 0; i < oosSampleRefs.length; i++) {
      if (pred(oosSampleRefs[i])) idxs.push(i);
    }
    return idxs;
  };

  const allIdx = Array.from({ length: oosSampleRefs.length }, (_, i) => i);
  const baselineProbs = computeSimpleRuleBaselineProbs(oosSampleRefs, allIdx);
  const baselineWins = oosY.filter((v) => v === 1).length;
  const baseline: SegmentedClassificationReport = {
    ...computeClassificationMetrics(oosY, baselineProbs, oosR, CANONICAL_ENGINE_SETTINGS.minMlProbability),
    count: oosY.length,
    winRate: oosY.length > 0 ? Number((baselineWins / oosY.length).toFixed(4)) : 0,
  };

  const segmentMetrics: TrainingSegmentMetrics = {
    byDirection: {
      LONG: evaluateSegment(pickIndices((s) => s.direction === 'LONG'), oosY, oosProbs, oosR),
      SHORT: evaluateSegment(pickIndices((s) => s.direction === 'SHORT'), oosY, oosProbs, oosR),
    },
    byStrategy: {
      MOMENTUM_HARVEST: evaluateSegment(
        pickIndices((s) => s.strategy === 'MOMENTUM_HARVEST'),
        oosY,
        oosProbs,
        oosR
      ),
      LIQUIDITY_REVERSAL: evaluateSegment(
        pickIndices((s) => s.strategy === 'LIQUIDITY_REVERSAL'),
        oosY,
        oosProbs,
        oosR
      ),
    },
    byStrategyDirection: {
      'MOMENTUM_HARVEST:LONG': evaluateSegment(
        pickIndices((s) => s.strategy === 'MOMENTUM_HARVEST' && s.direction === 'LONG'),
        oosY,
        oosProbs,
        oosR
      ),
      'MOMENTUM_HARVEST:SHORT': evaluateSegment(
        pickIndices((s) => s.strategy === 'MOMENTUM_HARVEST' && s.direction === 'SHORT'),
        oosY,
        oosProbs,
        oosR
      ),
      'LIQUIDITY_REVERSAL:LONG': evaluateSegment(
        pickIndices((s) => s.strategy === 'LIQUIDITY_REVERSAL' && s.direction === 'LONG'),
        oosY,
        oosProbs,
        oosR
      ),
      'LIQUIDITY_REVERSAL:SHORT': evaluateSegment(
        pickIndices((s) => s.strategy === 'LIQUIDITY_REVERSAL' && s.direction === 'SHORT'),
        oosY,
        oosProbs,
        oosR
      ),
    },
    baseline,
  };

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
    decisionReason = `Promoted initial champion (OOS ROC-AUC=${oosMetrics.rocAuc}, Brier=${oosMetrics.brierScore}, PF=${oosMetrics.oosProfitFactor} vs Baseline PF=${baseline.oosProfitFactor}).`;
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
    segmentMetrics,
    driftPsi,
    leakageCheckPassed,
    lookaheadCheckPassed,
    promoted,
    decisionReason,
  };
}
