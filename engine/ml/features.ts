import type {
  Candle,
  LiquidityMap,
  MarketRegime,
  MLFeatureVector,
  OrderFlowMetrics,
} from '../types';

export const FEATURE_NAMES: ReadonlyArray<keyof MLFeatureVector> = [
  'return1m',
  'return5m',
  'return15m',
  'bodyRatio1m',
  'upperWickAtrRatio',
  'lowerWickAtrRatio',
  'atrPct1m',
  'volatilityRatio',
  'relativeVolume1m',
  'volumeDeltaRatio',
  'orderbookImbalanceL5',
  'orderbookImbalanceL20',
  'spreadBps',
  'nearestLiquidityDistAtr',
  'sweepDetected',
  'reclaimConfirmed',
  'trend15mScore',
  'trend1hScore',
  'momentumVelocity',
  'vwapDistanceAtr',
  'fundingRateBps',
  'openInterestChangePct',
  'marketRegimeCode',
  'estimatedCostBps',
];

const REGIME_CODE: Record<MarketRegime, number> = {
  LOW_LIQUIDITY: -2,
  TRENDING_DOWN: -1,
  RANGING: 0,
  TRENDING_UP: 1,
  HIGH_VOLATILITY: 2,
};

function sanitize(value: number, min = -10, max = 10): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(min, Math.min(max, value));
}

export function extractMLFeatures(params: {
  candles1m: Candle[];
  candles5m: Candle[];
  candles15m: Candle[];
  liquidityMap: LiquidityMap;
  orderflow: OrderFlowMetrics;
  fundingRate: number;
  openInterestChangePct?: number;
  estimatedCostBps: number;
  sweepDetected: number;
  reclaimConfirmed: number;
}): MLFeatureVector {
  // Strictly use closed candles only to guarantee zero lookahead bias
  const c1 = params.candles1m.filter((c) => c.isClosed);
  const c5 = params.candles5m.filter((c) => c.isClosed);
  const c15 = params.candles15m.filter((c) => c.isClosed);

  const last = c1[c1.length - 1];
  const prev1 = c1[c1.length - 2] ?? last;
  const prev5 = c1[c1.length - 6] ?? c1[0] ?? last;
  const prev15 = c1[c1.length - 16] ?? c1[0] ?? last;

  const atr = Math.max(params.liquidityMap.atr1m, last.close * 0.0001);
  const range = Math.max(1e-12, last.high - last.low);
  const body = Math.abs(last.close - last.open);
  const upperWick = last.high - Math.max(last.open, last.close);
  const lowerWick = Math.min(last.open, last.close) - last.low;

  const avgVol15 =
    c1.length > 1
      ? c1.slice(-16, -1).reduce((s, c) => s + c.volume, 0) / Math.max(1, Math.min(15, c1.length - 1))
      : last.volume;

  const atr15m = Math.max(params.liquidityMap.atr15m, atr);
  const volRatio1mVs15m = atr15m > 0 ? atr / atr15m : 0.25;

  let nearestDistAtr = 3;
  if (params.liquidityMap.levels.length > 0) {
    const minDist = Math.min(
      ...params.liquidityMap.levels.map((l) => Math.abs(l.price - last.close))
    );
    nearestDistAtr = minDist / atr;
  }

  const vwapDistAtr =
    params.liquidityMap.vwap > 0 ? (last.close - params.liquidityMap.vwap) / atr : 0;

  const return1m = prev1.close > 0 ? ((last.close - prev1.close) / prev1.close) * 100 : 0;
  const return5m = prev5.close > 0 ? ((last.close - prev5.close) / prev5.close) * 100 : 0;
  const return15m = prev15.close > 0 ? ((last.close - prev15.close) / prev15.close) * 100 : 0;

  const trend15mScore =
    params.liquidityMap.trend15m === 'BULLISH'
      ? 1
      : params.liquidityMap.trend15m === 'BEARISH'
        ? -1
        : 0;
  const trend1hScore =
    params.liquidityMap.trend1h === 'BULLISH'
      ? 1
      : params.liquidityMap.trend1h === 'BEARISH'
        ? -1
        : 0;

  const c5Last = c5[c5.length - 1];
  const c15Last = c15[c15.length - 1];
  const bar3Ago = c1[c1.length - 4] ?? prev5;
  const velocity = (last.close - bar3Ago.close) / atr;
  const microFollow = c5Last && c15Last && c5Last.close > c15Last.open ? 0.1 : -0.1;

  return {
    return1m: sanitize(return1m, -5, 5),
    return5m: sanitize(return5m, -10, 10),
    return15m: sanitize(return15m, -15, 15),
    bodyRatio1m: sanitize(body / range, 0, 1),
    upperWickAtrRatio: sanitize(upperWick / atr, 0, 6),
    lowerWickAtrRatio: sanitize(lowerWick / atr, 0, 6),
    atrPct1m: sanitize((atr / Math.max(1e-12, last.close)) * 100, 0, 5),
    volatilityRatio: sanitize(volRatio1mVs15m, 0, 3),
    relativeVolume1m: sanitize(avgVol15 > 0 ? last.volume / avgVol15 : 1, 0, 15),
    volumeDeltaRatio: sanitize(params.orderflow.tradeImbalance, -1, 1),
    orderbookImbalanceL5: sanitize(params.orderflow.orderbookImbalanceL5, -1, 1),
    orderbookImbalanceL20: sanitize(params.orderflow.orderbookImbalanceL20, -1, 1),
    spreadBps: sanitize(params.orderflow.spreadBps, 0, 50),
    nearestLiquidityDistAtr: sanitize(nearestDistAtr, 0, 10),
    sweepDetected: params.sweepDetected ? 1 : 0,
    reclaimConfirmed: params.reclaimConfirmed ? 1 : 0,
    trend15mScore,
    trend1hScore,
    momentumVelocity: sanitize(velocity + microFollow, -8, 8),
    vwapDistanceAtr: sanitize(vwapDistAtr, -10, 10),
    fundingRateBps: sanitize(params.fundingRate * 10000, -50, 50),
    openInterestChangePct: sanitize(params.openInterestChangePct ?? 0, -25, 25),
    marketRegimeCode: REGIME_CODE[params.liquidityMap.regime] ?? 0,
    estimatedCostBps: sanitize(params.estimatedCostBps, 0, 100),
  };
}

export function vectorToArray(vec: MLFeatureVector): number[] {
  return FEATURE_NAMES.map((k) => vec[k]);
}
