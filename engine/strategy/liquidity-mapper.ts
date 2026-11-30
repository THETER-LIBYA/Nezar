import type {
  Candle,
  ContractSpec,
  LiquidityLevel,
  LiquidityMap,
  MarketRegime,
} from '../types';

/**
 * Asian Session is strictly defined as 00:00:00 UTC to 07:59:59 UTC each calendar UTC day.
 * VWAP resets daily at 00:00:00 UTC using typical price (H + L + C) / 3 weighted by base volume.
 */
export function computeATR(candles: Candle[], period = 14): number {
  const closed = candles.filter((c) => c.isClosed);
  if (closed.length < 2) return 0;
  const slice = closed.slice(-(period + 1));
  const trs: number[] = [];
  for (let i = 1; i < slice.length; i++) {
    const cur = slice[i];
    const prev = slice[i - 1];
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prev.close),
      Math.abs(cur.low - prev.close)
    );
    trs.push(tr);
  }
  if (trs.length === 0) return 0;
  return trs.reduce((a, b) => a + b, 0) / trs.length;
}

export function computeDailyUtcVWAP(candles1m: Candle[]): number {
  const closed = candles1m.filter((c) => c.isClosed);
  if (closed.length === 0) return 0;
  const latest = closed[closed.length - 1];
  const latestDay = new Date(latest.openTime).toISOString().slice(0, 10);

  let pvSum = 0;
  let vSum = 0;
  for (const c of closed) {
    if (new Date(c.openTime).toISOString().slice(0, 10) !== latestDay) continue;
    const typical = (c.high + c.low + c.close) / 3;
    pvSum += typical * c.volume;
    vSum += c.volume;
  }
  return vSum > 0 ? pvSum / vSum : latest.close;
}

function detectSwings(
  candles: Candle[],
  lookbackLeft = 3,
  lookbackRight = 3
): { highs: Array<{ price: number; time: number }>; lows: Array<{ price: number; time: number }> } {
  const closed = candles.filter((c) => c.isClosed);
  const highs: Array<{ price: number; time: number }> = [];
  const lows: Array<{ price: number; time: number }> = [];

  for (let i = lookbackLeft; i < closed.length - lookbackRight; i++) {
    const pivot = closed[i];
    let isHigh = true;
    let isLow = true;
    for (let j = i - lookbackLeft; j <= i + lookbackRight; j++) {
      if (j === i) continue;
      if (closed[j].high >= pivot.high) isHigh = false;
      if (closed[j].low <= pivot.low) isLow = false;
    }
    if (isHigh) highs.push({ price: pivot.high, time: pivot.closeTime });
    if (isLow) lows.push({ price: pivot.low, time: pivot.closeTime });
  }
  return { highs, lows };
}

function detectTrendStructure(candles: Candle[]): 'BULLISH' | 'BEARISH' | 'NEUTRAL' {
  const closed = candles.filter((c) => c.isClosed);
  if (closed.length < 20) return 'NEUTRAL';
  const swings = detectSwings(closed.slice(-40), 2, 2);
  const recentHighs = swings.highs.slice(-2);
  const recentLows = swings.lows.slice(-2);

  const emaFast = computeEMA(closed.map((c) => c.close), 9);
  const emaSlow = computeEMA(closed.map((c) => c.close), 21);
  const lastClose = closed[closed.length - 1].close;

  if (recentHighs.length === 2 && recentLows.length === 2) {
    const hh = recentHighs[1].price > recentHighs[0].price;
    const hl = recentLows[1].price > recentLows[0].price;
    const lh = recentHighs[1].price < recentHighs[0].price;
    const ll = recentLows[1].price < recentLows[0].price;

    if (hh && hl && emaFast > emaSlow) return 'BULLISH';
    if (lh && ll && emaFast < emaSlow) return 'BEARISH';
  }

  if (lastClose > emaFast && emaFast > emaSlow * 1.0005) return 'BULLISH';
  if (lastClose < emaFast && emaFast < emaSlow * 0.9995) return 'BEARISH';
  return 'NEUTRAL';
}

function computeEMA(values: number[], period: number): number {
  if (values.length === 0) return 0;
  const k = 2 / (period + 1);
  let ema = values[0];
  for (let i = 1; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
  }
  return ema;
}

export function buildLiquidityMap(params: {
  symbol: string;
  spec: ContractSpec;
  candles1m: Candle[];
  candles5m: Candle[];
  candles15m: Candle[];
  candles1h: Candle[];
}): LiquidityMap {
  const { symbol, spec, candles1m, candles5m, candles15m, candles1h } = params;
  const closed1m = candles1m.filter((c) => c.isClosed);
  const closed5m = candles5m.filter((c) => c.isClosed);
  const closed15m = candles15m.filter((c) => c.isClosed);
  const closed1h = candles1h.filter((c) => c.isClosed);

  const atr1m = computeATR(closed1m, 14);
  const atr15m = computeATR(closed15m, 14);
  const vwap = computeDailyUtcVWAP(closed1m);

  // Dynamic tolerance for Equal Highs / Equal Lows based on tickSize & volatility
  const eqTolerance = Math.max(spec.tickSize * 3, atr1m * 0.18);

  const levels: LiquidityLevel[] = [];

  if (vwap > 0) {
    levels.push({
      type: 'VWAP',
      timeframe: '1m',
      price: vwap,
      tolerance: eqTolerance,
      strength: 0.85,
      swept: false,
      label: 'Daily UTC VWAP',
    });
  }

  // Previous UTC Day High / Low from 1h candles
  const referenceTime = closed1m[closed1m.length - 1]?.openTime ?? Date.now();
  const todayUtcStr = new Date(referenceTime).toISOString().slice(0, 10);
  const yesterdayDate = new Date(referenceTime - 86_400_000).toISOString().slice(0, 10);

  let pdh: number | null = null;
  let pdl: number | null = null;
  let asianHigh: number | null = null;
  let asianLow: number | null = null;

  for (const c of closed1h) {
    const d = new Date(c.openTime);
    const dayStr = d.toISOString().slice(0, 10);
    if (dayStr === yesterdayDate) {
      pdh = pdh === null ? c.high : Math.max(pdh, c.high);
      pdl = pdl === null ? c.low : Math.min(pdl, c.low);
    }
    const utcHour = d.getUTCHours();
    if (dayStr === todayUtcStr && utcHour >= 0 && utcHour < 8) {
      asianHigh = asianHigh === null ? c.high : Math.max(asianHigh, c.high);
      asianLow = asianLow === null ? c.low : Math.min(asianLow, c.low);
    }
  }

  if (pdh !== null) {
    levels.push({
      type: 'PDH',
      timeframe: '1h',
      price: pdh,
      tolerance: eqTolerance,
      strength: 1.0,
      swept: false,
      label: 'Previous Day High',
    });
  }
  if (pdl !== null) {
    levels.push({
      type: 'PDL',
      timeframe: '1h',
      price: pdl,
      tolerance: eqTolerance,
      strength: 1.0,
      swept: false,
      label: 'Previous Day Low',
    });
  }
  if (asianHigh !== null) {
    levels.push({
      type: 'ASIAN_HIGH',
      timeframe: '1h',
      price: asianHigh,
      tolerance: eqTolerance,
      strength: 0.9,
      swept: false,
      label: 'Asian Session High (00-08 UTC)',
    });
  }
  if (asianLow !== null) {
    levels.push({
      type: 'ASIAN_LOW',
      timeframe: '1h',
      price: asianLow,
      tolerance: eqTolerance,
      strength: 0.9,
      swept: false,
      label: 'Asian Session Low (00-08 UTC)',
    });
  }

  // 5m & 15m Swing Highs/Lows + Equal Highs/Lows
  const swings5m = detectSwings(closed5m.slice(-80), 3, 3);
  const swings15m = detectSwings(closed15m.slice(-60), 2, 2);

  for (const h of swings5m.highs.slice(-6)) {
    levels.push({
      type: 'SWING_HIGH',
      timeframe: '5m',
      price: h.price,
      tolerance: eqTolerance,
      strength: 0.72,
      swept: false,
      label: '5m Swing High',
    });
  }
  for (const l of swings5m.lows.slice(-6)) {
    levels.push({
      type: 'SWING_LOW',
      timeframe: '5m',
      price: l.price,
      tolerance: eqTolerance,
      strength: 0.72,
      swept: false,
      label: '5m Swing Low',
    });
  }
  for (const h of swings15m.highs.slice(-4)) {
    levels.push({
      type: 'PRIOR_BREAKOUT',
      timeframe: '15m',
      price: h.price,
      tolerance: eqTolerance,
      strength: 0.85,
      swept: false,
      label: '15m Structure High',
    });
  }
  for (const l of swings15m.lows.slice(-4)) {
    levels.push({
      type: 'PRIOR_BREAKOUT',
      timeframe: '15m',
      price: l.price,
      tolerance: eqTolerance,
      strength: 0.85,
      swept: false,
      label: '15m Structure Low',
    });
  }

  // Equal Highs (EQH) & Equal Lows (EQL)
  const combinedHighs = [...swings5m.highs, ...swings15m.highs];
  for (let i = 0; i < combinedHighs.length; i++) {
    for (let j = i + 1; j < combinedHighs.length; j++) {
      if (Math.abs(combinedHighs[i].price - combinedHighs[j].price) <= eqTolerance) {
        const avg = (combinedHighs[i].price + combinedHighs[j].price) / 2;
        levels.push({
          type: 'EQH',
          timeframe: '5m',
          price: avg,
          tolerance: eqTolerance,
          strength: 0.95,
          swept: false,
          label: 'Equal Highs Pool',
        });
        break;
      }
    }
  }

  const combinedLows = [...swings5m.lows, ...swings15m.lows];
  for (let i = 0; i < combinedLows.length; i++) {
    for (let j = i + 1; j < combinedLows.length; j++) {
      if (Math.abs(combinedLows[i].price - combinedLows[j].price) <= eqTolerance) {
        const avg = (combinedLows[i].price + combinedLows[j].price) / 2;
        levels.push({
          type: 'EQL',
          timeframe: '5m',
          price: avg,
          tolerance: eqTolerance,
          strength: 0.95,
          swept: false,
          label: 'Equal Lows Pool',
        });
        break;
      }
    }
  }

  // Trend & Market Regime classification
  const trend15m = detectTrendStructure(closed15m);
  const trend1h = detectTrendStructure(closed1h);
  const lastPrice = closed1m[closed1m.length - 1]?.close ?? 0;
  const atrPct1m = lastPrice > 0 ? (atr1m / lastPrice) * 100 : 0;

  let regime: MarketRegime = 'RANGING';
  if (atrPct1m > 0.65) {
    regime = 'HIGH_VOLATILITY';
  } else if (atrPct1m < 0.03) {
    regime = 'LOW_LIQUIDITY';
  } else if (trend15m === 'BULLISH' && trend1h !== 'BEARISH') {
    regime = 'TRENDING_UP';
  } else if (trend15m === 'BEARISH' && trend1h !== 'BULLISH') {
    regime = 'TRENDING_DOWN';
  }

  return {
    symbol,
    vwap,
    pdh,
    pdl,
    asianHigh,
    asianLow,
    levels,
    atr1m,
    atr15m,
    regime,
    trend15m,
    trend1h,
    computedAt: Date.now(),
  };
}
