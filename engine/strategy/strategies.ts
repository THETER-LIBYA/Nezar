import crypto from 'node:crypto';
import type {
  Candle,
  ContractSpec,
  Direction,
  EngineSettings,
  LiquidityLevel,
  LiquidityMap,
  OpenPositionState,
  OrderFlowMetrics,
  SignalCandidate,
} from '../types';
import { extractMLFeatures } from '../ml/features';

export interface StrategyEvaluationInput {
  symbol: string;
  spec: ContractSpec;
  candles1m: Candle[];
  candles5m: Candle[];
  candles15m: Candle[];
  liquidityMap: LiquidityMap;
  orderflow: OrderFlowMetrics;
  settings: EngineSettings;
  estimatedCostBps: number;
  openInterestChangePct?: number;
  scoreFeatures: (features: SignalCandidate['features'], direction: Direction) => {
    rawScore: number;
    mlProbability: number | null;
    calibratedProbability: number | null;
    modelVersion: string;
  };
}

export function evaluateStrategies(input: StrategyEvaluationInput): SignalCandidate | null {
  const closed1m = input.candles1m.filter((c) => c.isClosed);
  if (closed1m.length < 30 || input.liquidityMap.atr1m <= 0) {
    return null;
  }

  const candidates: SignalCandidate[] = [];

  if (input.settings.enableLiquidityReversal) {
    const rev = evaluateLiquidityReversal(input, closed1m);
    if (rev) candidates.push(rev);
  }

  if (input.settings.enableMomentumHarvest) {
    const mom = evaluateMomentumHarvest(input, closed1m);
    if (mom) candidates.push(mom);
  }

  if (candidates.length === 0) return null;
  candidates.sort(
    (a, b) => (b.calibratedProbability ?? b.rawScore) - (a.calibratedProbability ?? a.rawScore)
  );
  return candidates[0];
}

function evaluateMomentumHarvest(
  input: StrategyEvaluationInput,
  closed1m: Candle[]
): SignalCandidate | null {
  const { symbol, spec, liquidityMap, orderflow, settings } = input;
  const last = closed1m[closed1m.length - 1];
  const prev15 = closed1m.slice(-16, -1);
  const avgVol = prev15.reduce((s, c) => s + c.volume, 0) / prev15.length;
  const volRatio = avgVol > 0 ? last.volume / avgVol : 0;

  if (volRatio < settings.momentumVolumeRatio) return null;

  const recentHigh = Math.max(...closed1m.slice(-10, -1).map((c) => c.high));
  const recentLow = Math.min(...closed1m.slice(-10, -1).map((c) => c.low));
  const atr = liquidityMap.atr1m;

  let direction: Direction | null = null;
  const vwap = liquidityMap.vwap > 0 ? liquidityMap.vwap : last.close;
  const neutralBullConfirm =
    liquidityMap.trend15m === 'NEUTRAL' &&
    last.close > vwap &&
    orderflow.orderbookImbalanceL5 >= 0.05 &&
    orderflow.tradeImbalance > 0.14;
  const neutralBearConfirm =
    liquidityMap.trend15m === 'NEUTRAL' &&
    last.close < vwap &&
    orderflow.orderbookImbalanceL5 <= -0.05 &&
    orderflow.tradeImbalance < -0.14;

  if (
    last.close > recentHigh &&
    last.close > last.open &&
    ((liquidityMap.trend15m === 'BULLISH' && orderflow.tradeImbalance > 0.1) || neutralBullConfirm)
  ) {
    direction = 'LONG';
  } else if (
    last.close < recentLow &&
    last.close < last.open &&
    ((liquidityMap.trend15m === 'BEARISH' && orderflow.tradeImbalance < -0.1) || neutralBearConfirm)
  ) {
    direction = 'SHORT';
  }

  if (!direction) return null;

  const entryPrice = last.close;
  const stopDist = Math.max(atr * 1.35, spec.tickSize * 6);
  const stopPrice =
    direction === 'LONG'
      ? Math.min(last.low - spec.tickSize * 2, entryPrice - stopDist)
      : Math.max(last.high + spec.tickSize * 2, entryPrice + stopDist);

  const actualRisk = Math.abs(entryPrice - stopPrice);
  if (actualRisk <= 0) return null;

  const minTargetR = Math.max(1.5, settings.minNetRr);
  const targetLevel = findNextTargetLevel(liquidityMap.levels, entryPrice, direction);
  const tp1Price = direction === 'LONG' ? entryPrice + actualRisk * 0.8 : entryPrice - actualRisk * 0.8;
  const defaultTp2R = Math.max(1.8, minTargetR);
  const defaultTp2 =
    direction === 'LONG' ? entryPrice + actualRisk * defaultTp2R : entryPrice - actualRisk * defaultTp2R;
  const tp2Price =
    targetLevel && Math.abs(targetLevel.price - entryPrice) >= actualRisk * minTargetR
      ? targetLevel.price
      : defaultTp2;

  const rewardDist = Math.abs(tp2Price - entryPrice);
  if (rewardDist / actualRisk < settings.minNetRr) return null;

  const features = extractMLFeatures({
    candles1m: closed1m,
    candles5m: input.candles5m,
    candles15m: input.candles15m,
    liquidityMap,
    orderflow,
    fundingRate: spec.fundingRate,
    openInterestChangePct: input.openInterestChangePct,
    estimatedCostBps: input.estimatedCostBps,
    sweepDetected: 0,
    reclaimConfirmed: 0,
  });

  const scored = input.scoreFeatures(features, direction);

  return {
    id: crypto.randomUUID(),
    symbol,
    strategy: 'MOMENTUM_HARVEST',
    direction,
    entryPrice,
    stopPrice,
    tp1Price,
    tp2Price,
    candleCloseTime: last.closeTime,
    atr1m: atr,
    marketRegime: liquidityMap.regime,
    features,
    ...scored,
    liquidityContext: {
      targetLevel: targetLevel ?? undefined,
      vwap: liquidityMap.vwap,
      pdh: liquidityMap.pdh,
      pdl: liquidityMap.pdl,
      asianHigh: liquidityMap.asianHigh,
      asianLow: liquidityMap.asianLow,
    },
    orderflow,
    rationale: [
      `15m trend ${liquidityMap.trend15m}`,
      `1m closed BOS with ${volRatio.toFixed(2)}x relative volume`,
      `Orderflow trade imbalance ${(orderflow.tradeImbalance * 100).toFixed(1)}%`,
    ],
  };
}

function evaluateLiquidityReversal(
  input: StrategyEvaluationInput,
  closed1m: Candle[]
): SignalCandidate | null {
  const { symbol, spec, liquidityMap, orderflow, settings } = input;
  const atr = liquidityMap.atr1m;
  const last = closed1m[closed1m.length - 1];
  const prev = closed1m[closed1m.length - 2];
  const avgVol = closed1m.slice(-16, -1).reduce((s, c) => s + c.volume, 0) / 15;

  for (const lvl of liquidityMap.levels) {
    const isVwap = lvl.type === 'VWAP';

    // Bearish Sweep & Reclaim
    const sweptAboveLast = last.high > lvl.price + lvl.tolerance * 0.25 && last.close < lvl.price;
    const sweptAbovePrev =
      prev.high > lvl.price + lvl.tolerance * 0.25 &&
      prev.close >= lvl.price &&
      last.close < lvl.price;

    if (sweptAboveLast || sweptAbovePrev) {
      // Continuation guard: if aggressive buy delta remains strongly positive without absorption, breakout may still continue
      if (orderflow.tradeImbalance > 0.22 && orderflow.absorptionScore < 0.3) {
        continue;
      }

      const sweepCandle = sweptAboveLast ? last : prev;
      const range = Math.max(spec.tickSize, sweepCandle.high - sweepCandle.low);
      const upperWick = sweepCandle.high - Math.max(sweepCandle.open, sweepCandle.close);
      const wickToRange = upperWick / range;
      const wickToAtr = upperWick / atr;
      const volRatio = avgVol > 0 ? sweepCandle.volume / avgVol : 0;

      const minWickRange = isVwap ? 0.38 : 0.3;
      const minWickAtr = isVwap ? 0.42 : 0.35;
      if (
        wickToRange >= minWickRange &&
        wickToAtr >= minWickAtr &&
        volRatio >= 1.1 &&
        (orderflow.tradeImbalance < -0.04 ||
          orderflow.orderbookImbalanceL5 < -0.1 ||
          (orderflow.absorptionScore > 0.3 && orderflow.absorptionBias !== 'BULLISH_ABSORPTION'))
      ) {
        const entryPrice = last.close;
        const stopPrice = Math.max(last.high, prev.high) + Math.max(atr * 0.35, spec.tickSize * 3);
        const risk = Math.abs(stopPrice - entryPrice);
        if (risk <= 0) continue;

        const minTargetR = Math.max(1.5, settings.minNetRr);
        const targetLevel = findNextTargetLevel(liquidityMap.levels, entryPrice, 'SHORT');
        const tp1Price = entryPrice - risk * 0.75;
        const defaultTp2 = entryPrice - risk * Math.max(2.0, minTargetR);
        const tp2Price =
          targetLevel && entryPrice - targetLevel.price >= risk * minTargetR
            ? targetLevel.price
            : defaultTp2;

        if (Math.abs(tp2Price - entryPrice) / risk < settings.minNetRr) continue;

        const features = extractMLFeatures({
          candles1m: closed1m,
          candles5m: input.candles5m,
          candles15m: input.candles15m,
          liquidityMap,
          orderflow,
          fundingRate: spec.fundingRate,
          openInterestChangePct: input.openInterestChangePct,
          estimatedCostBps: input.estimatedCostBps,
          sweepDetected: 1,
          reclaimConfirmed: 1,
        });
        const scored = input.scoreFeatures(features, 'SHORT');

        return {
          id: crypto.randomUUID(),
          symbol,
          strategy: 'LIQUIDITY_REVERSAL',
          direction: 'SHORT',
          entryPrice,
          stopPrice,
          tp1Price,
          tp2Price,
          candleCloseTime: last.closeTime,
          atr1m: atr,
          marketRegime: liquidityMap.regime,
          features,
          ...scored,
          liquidityContext: {
            sweptLevel: { ...lvl, swept: true, sweptAt: sweepCandle.closeTime },
            targetLevel: targetLevel ?? undefined,
            vwap: liquidityMap.vwap,
            pdh: liquidityMap.pdh,
            pdl: liquidityMap.pdl,
            asianHigh: liquidityMap.asianHigh,
            asianLow: liquidityMap.asianLow,
          },
          orderflow,
          rationale: [
            `Swept ${lvl.label} (${lvl.price}) and reclaimed inside`,
            `Upper wick ${(wickToRange * 100).toFixed(0)}% of range (${wickToAtr.toFixed(2)}x ATR)`,
            `Orderflow delta ${orderflow.volumeDelta.toFixed(0)} / absorption ${(orderflow.absorptionScore * 100).toFixed(0)}%`,
          ],
        };
      }
    }

    // Bullish Sweep & Reclaim
    const sweptBelowLast = last.low < lvl.price - lvl.tolerance * 0.25 && last.close > lvl.price;
    const sweptBelowPrev =
      prev.low < lvl.price - lvl.tolerance * 0.25 &&
      prev.close <= lvl.price &&
      last.close > lvl.price;

    if (sweptBelowLast || sweptBelowPrev) {
      // Continuation guard against falling knife breakdown
      if (orderflow.tradeImbalance < -0.22 && orderflow.absorptionScore < 0.3) {
        continue;
      }

      const sweepCandle = sweptBelowLast ? last : prev;
      const range = Math.max(spec.tickSize, sweepCandle.high - sweepCandle.low);
      const lowerWick = Math.min(sweepCandle.open, sweepCandle.close) - sweepCandle.low;
      const wickToRange = lowerWick / range;
      const wickToAtr = lowerWick / atr;
      const volRatio = avgVol > 0 ? sweepCandle.volume / avgVol : 0;

      const minWickRange = isVwap ? 0.38 : 0.3;
      const minWickAtr = isVwap ? 0.42 : 0.35;
      if (
        wickToRange >= minWickRange &&
        wickToAtr >= minWickAtr &&
        volRatio >= 1.1 &&
        (orderflow.tradeImbalance > 0.04 ||
          orderflow.orderbookImbalanceL5 > 0.1 ||
          (orderflow.absorptionScore > 0.3 && orderflow.absorptionBias !== 'BEARISH_ABSORPTION'))
      ) {
        const entryPrice = last.close;
        const stopPrice = Math.min(last.low, prev.low) - Math.max(atr * 0.35, spec.tickSize * 3);
        const risk = Math.abs(entryPrice - stopPrice);
        if (risk <= 0) continue;

        const minTargetR = Math.max(1.5, settings.minNetRr);
        const targetLevel = findNextTargetLevel(liquidityMap.levels, entryPrice, 'LONG');
        const tp1Price = entryPrice + risk * 0.75;
        const defaultTp2 = entryPrice + risk * Math.max(2.0, minTargetR);
        const tp2Price =
          targetLevel && targetLevel.price - entryPrice >= risk * minTargetR
            ? targetLevel.price
            : defaultTp2;

        if (Math.abs(tp2Price - entryPrice) / risk < settings.minNetRr) continue;

        const features = extractMLFeatures({
          candles1m: closed1m,
          candles5m: input.candles5m,
          candles15m: input.candles15m,
          liquidityMap,
          orderflow,
          fundingRate: spec.fundingRate,
          openInterestChangePct: input.openInterestChangePct,
          estimatedCostBps: input.estimatedCostBps,
          sweepDetected: 1,
          reclaimConfirmed: 1,
        });
        const scored = input.scoreFeatures(features, 'LONG');

        return {
          id: crypto.randomUUID(),
          symbol,
          strategy: 'LIQUIDITY_REVERSAL',
          direction: 'LONG',
          entryPrice,
          stopPrice,
          tp1Price,
          tp2Price,
          candleCloseTime: last.closeTime,
          atr1m: atr,
          marketRegime: liquidityMap.regime,
          features,
          ...scored,
          liquidityContext: {
            sweptLevel: { ...lvl, swept: true, sweptAt: sweepCandle.closeTime },
            targetLevel: targetLevel ?? undefined,
            vwap: liquidityMap.vwap,
            pdh: liquidityMap.pdh,
            pdl: liquidityMap.pdl,
            asianHigh: liquidityMap.asianHigh,
            asianLow: liquidityMap.asianLow,
          },
          orderflow,
          rationale: [
            `Swept ${lvl.label} (${lvl.price}) and reclaimed above`,
            `Lower wick ${(wickToRange * 100).toFixed(0)}% of range (${wickToAtr.toFixed(2)}x ATR)`,
            `Orderflow delta ${orderflow.volumeDelta.toFixed(0)} / absorption ${(orderflow.absorptionScore * 100).toFixed(0)}%`,
          ],
        };
      }
    }
  }

  return null;
}

function findNextTargetLevel(
  levels: LiquidityLevel[],
  entryPrice: number,
  direction: Direction
): LiquidityLevel | null {
  const candidates = levels.filter((l) =>
    direction === 'LONG' ? l.price > entryPrice * 1.001 : l.price < entryPrice * 0.999
  );
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => Math.abs(a.price - entryPrice) - Math.abs(b.price - entryPrice));
  return candidates[0];
}

export function shouldTriggerTimeStop(params: {
  position: OpenPositionState;
  orderflow: OrderFlowMetrics;
  timeStopSeconds: number;
  now?: number;
}): { trigger: boolean; reason?: string } {
  const now = params.now ?? Date.now();
  const openedAt = params.position.openedAt ?? now;
  const elapsedSec = (now - openedAt) / 1000;
  if (elapsedSec < params.timeStopSeconds) {
    return { trigger: false };
  }

  if (params.position.tp1Filled) {
    return { trigger: false };
  }

  const sl = params.position.stopLossPrice;
  const riskDist = sl ? Math.abs(params.position.entryPrice - sl) : params.position.entryPrice * 0.004;
  const favorableMove =
    params.position.direction === 'LONG'
      ? params.position.markPrice - params.position.entryPrice
      : params.position.entryPrice - params.position.markPrice;
  const currentR = riskDist > 0 ? favorableMove / riskDist : 0;

  const adverseOrderflow =
    params.position.direction === 'LONG'
      ? params.orderflow.tradeImbalance < -0.1
      : params.orderflow.tradeImbalance > 0.1;

  if (currentR < 0.35 && adverseOrderflow) {
    return {
      trigger: true,
      reason: `Conditioned Time Stop (${Math.round(elapsedSec)}s): progress ${currentR.toFixed(2)}R < 0.35R with adverse orderflow`,
    };
  }

  return { trigger: false };
}
