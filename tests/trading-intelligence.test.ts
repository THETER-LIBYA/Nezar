import { describe, expect, it } from 'vitest';
import {
  estimateRealCloseCost,
  evaluateRiskAndCosts,
  ExecutionCostCalibrator,
} from '@/engine/risk/risk-engine';
import { buildLiquidityMap } from '@/engine/strategy/liquidity-mapper';
import { estimateWalkImpactBps, OrderFlowTracker } from '@/engine/strategy/orderflow';
import { evaluateStrategies, shouldTriggerTimeStop } from '@/engine/strategy/strategies';
import type {
  AccountSnapshot,
  Candle,
  ContractSpec,
  EngineSettings,
  LiquidityMap,
  OrderBookSnapshot,
  SignalCandidate,
} from '@/engine/types';

function makeCandles(
  count: number,
  startTs: number,
  intervalMs: number,
  basePrice = 100,
  stepDelta = 0.08
): Candle[] {
  const out: Candle[] = [];
  let p = basePrice;
  for (let i = 0; i < count; i++) {
    const open = p;
    const close = p + (i % 3 === 0 ? stepDelta * 2 : -stepDelta * 0.5);
    const high = Math.max(open, close) + 0.25;
    const low = Math.min(open, close) - 0.25;
    out.push({
      openTime: startTs + i * intervalMs,
      closeTime: startTs + (i + 1) * intervalMs - 1,
      open,
      high,
      low,
      close,
      volume: 1000,
      quoteVolume: 1000 * close,
      trades: 40,
      takerBuyBaseVolume: 550,
      takerBuyQuoteVolume: 550 * close,
      isClosed: true,
    });
    p = close;
  }
  return out;
}

const SPEC: ContractSpec = {
  symbol: 'SOLUSDT',
  baseAsset: 'SOL',
  quoteAsset: 'USDT',
  contractType: 'PERPETUAL',
  status: 'TRADING',
  pricePrecision: 3,
  quantityPrecision: 1,
  tickSize: 0.01,
  tickSizeStr: '0.01',
  stepSize: 0.1,
  stepSizeStr: '0.1',
  minQty: 0.1,
  maxQty: 100000,
  marketStepSize: 0.1,
  marketMinQty: 0.1,
  minNotional: 5,
  makerCommissionRate: 0.0002,
  takerCommissionRate: 0.0005,
  leverageBrackets: [
    { bracket: 1, initialLeverage: 25, notionalCap: 50000, notionalFloor: 0, maintMarginRatio: 0.01, cum: 0 },
  ],
  maxLeverage: 25,
  fundingRate: 0.0001,
  nextFundingTime: Date.now() + 3_600_000,
  updatedAt: Date.now(),
};

const SETTINGS: EngineSettings = {
  tradingEnabled: true,
  maxRiskPerTradePct: 1.0,
  maxDailyLossPct: 3.0,
  maxOpenPositions: 2,
  maxAggregateExposurePct: 200,
  maxLeveragePolicy: 20,
  consecutiveLossLimit: 3,
  cooldownMinutes: 15,
  minMlProbability: 0.55,
  minNetRr: 1.3,
  momentumVolumeRatio: 1.3,
  timeStopSeconds: 180,
  enableMomentumHarvest: true,
  enableLiquidityReversal: true,
  preferLowNominalPrice: true,
  staleDataThresholdMs: 3500,
  emergencyStop: false,
};

function makeBaseSignal(now: number, flow: ReturnType<OrderFlowTracker['computeMetrics']>): SignalCandidate {
  return {
    id: '11111111-1111-1111-1111-111111111111',
    symbol: 'SOLUSDT',
    strategy: 'MOMENTUM_HARVEST',
    direction: 'LONG',
    entryPrice: 100,
    stopPrice: 99,
    tp1Price: 100.8,
    tp2Price: 102.2,
    candleCloseTime: now,
    atr1m: 0.4,
    marketRegime: 'TRENDING_UP',
    features: {
      return1m: 0.2,
      return5m: 0.5,
      return15m: 1,
      bodyRatio1m: 0.7,
      upperWickAtrRatio: 0.2,
      lowerWickAtrRatio: 0.2,
      atrPct1m: 0.4,
      volatilityRatio: 0.3,
      relativeVolume1m: 1.6,
      volumeDeltaRatio: 0.4,
      orderbookImbalanceL5: 0.3,
      orderbookImbalanceL20: 0.2,
      spreadBps: 2,
      nearestLiquidityDistAtr: 1.5,
      sweepDetected: 0,
      reclaimConfirmed: 0,
      trend15mScore: 1,
      trend1hScore: 1,
      momentumVelocity: 1.2,
      vwapDistanceAtr: 0.5,
      fundingRateBps: 1,
      openInterestChangePct: 0.45,
      marketRegimeCode: 1,
      estimatedCostBps: 12,
    },
    rawScore: 0.65,
    mlProbability: 0.65,
    calibratedProbability: 0.64,
    modelVersion: 'test',
    liquidityContext: { vwap: 99.5, pdh: 103, pdl: 97, asianHigh: 101, asianLow: 98 },
    orderflow: flow,
    rationale: ['test'],
  };
}

describe('Liquidity Harvest, Order Flow, Strategies & Risk Engine', () => {
  it('maps fixed UTC Asian session levels, PDH/PDL, EQH/EQL, swings, and daily VWAP', () => {
    const dayStart = Date.UTC(2026, 10, 29, 0, 0, 0);
    const c1h = makeCandles(48, dayStart - 86_400_000, 3_600_000, 100);
    const c15m = makeCandles(80, dayStart, 900_000, 102);
    const c5m = makeCandles(80, dayStart, 300_000, 102);
    const c1m = makeCandles(80, dayStart + 6 * 3_600_000, 60_000, 103);

    const map = buildLiquidityMap({
      symbol: 'SOLUSDT',
      spec: SPEC,
      candles1m: c1m,
      candles5m: c5m,
      candles15m: c15m,
      candles1h: c1h,
    });

    expect(map.pdh).not.toBeNull();
    expect(map.pdl).not.toBeNull();
    expect(map.asianHigh).not.toBeNull();
    expect(map.asianLow).not.toBeNull();
    expect(map.vwap).toBeGreaterThan(0);
    expect(map.levels.length).toBeGreaterThan(4);
  });

  it('computes aggressive delta, liquidity walls, sudden liquidity removal, absorption & book walk impact', () => {
    const tracker = new OrderFlowTracker();
    const now = Date.now();
    for (let i = 0; i < 10; i++) {
      tracker.recordAggTrade({
        symbol: 'SOLUSDT',
        aggTradeId: i,
        price: 105,
        quantity: 20,
        notional: 2100,
        timestamp: now - 5000 + i * 200,
        isBuyerMaker: false,
      });
    }

    const richBook: OrderBookSnapshot = {
      symbol: 'SOLUSDT',
      lastUpdateId: 10,
      synced: true,
      bids: [
        { price: 104.99, qty: 200 },
        { price: 104.98, qty: 210 },
        { price: 104.97, qty: 190 },
        { price: 104.96, qty: 205 },
        { price: 104.95, qty: 195 },
        { price: 104.94, qty: 200 },
        { price: 104.93, qty: 185 },
        { price: 104.92, qty: 210 },
        { price: 104.91, qty: 195 },
        { price: 104.90, qty: 205 },
        { price: 104.85, qty: 12000 }, // clear statistical bid wall (> mean + 2.5*std)
      ],
      asks: [
        { price: 105.01, qty: 50 },
        { price: 105.05, qty: 60 },
      ],
      bestBid: 104.99,
      bestAsk: 105.01,
      midPrice: 105,
      spreadBps: 1.9,
      updatedAt: now,
    };

    const flow1 = tracker.computeMetrics('SOLUSDT', richBook);
    expect(flow1.aggressiveBuyVolume).toBe(21000);
    expect(flow1.tradeImbalance).toBe(1);
    expect(flow1.orderbookImbalanceL5).toBeGreaterThan(0.5);
    expect(flow1.bidWalls.length).toBeGreaterThan(0);

    // Collapse bid depth suddenly by >70% to detect liquidity withdrawal
    const pulledBook: OrderBookSnapshot = {
      ...richBook,
      bids: [{ price: 104.99, qty: 2 }],
      updatedAt: now + 1000,
    };
    const flow2 = tracker.computeMetrics('SOLUSDT', pulledBook);
    expect(flow2.suddenLiquidityRemoval).toBe(true);

    // Multi-level walk impact check
    const impact = estimateWalkImpactBps(richBook.asks, richBook.midPrice, 15000);
    expect(impact).toBeGreaterThan(0);
  });

  it('triggers Momentum Harvest on aligned trend + volume spike + BOS and Liquidity Reversal on sweep+reclaim while blocking continuations', () => {
    const baseTs = Date.UTC(2026, 10, 29, 8, 0, 0);
    const c15m = makeCandles(30, baseTs - 30 * 900_000, 900_000, 100, 0.25);
    const c5m = makeCandles(40, baseTs - 40 * 300_000, 300_000, 100, 0.1);
    const c1m = makeCandles(35, baseTs, 60_000, 100, 0.02);

    // Breakout 1m candle for Momentum Harvest
    const prevHigh = Math.max(...c1m.slice(-10).map((c) => c.high));
    c1m.push({
      openTime: baseTs + 35 * 60_000,
      closeTime: baseTs + 36 * 60_000 - 1,
      open: prevHigh - 0.1,
      high: prevHigh + 0.9,
      low: prevHigh - 0.15,
      close: prevHigh + 0.75,
      volume: 2500,
      quoteVolume: 2500 * (prevHigh + 0.75),
      trades: 120,
      takerBuyBaseVolume: 1800,
      takerBuyQuoteVolume: 1800 * (prevHigh + 0.75),
      isClosed: true,
    });

    const liqMap: LiquidityMap = {
      symbol: 'SOLUSDT',
      vwap: 100,
      pdh: 112,
      pdl: 95,
      asianHigh: 108,
      asianLow: 98,
      levels: [
        { type: 'PDH', timeframe: '1d', price: 112, tolerance: 0.1, strength: 1, swept: false, label: 'PDH' },
      ],
      atr1m: 0.45,
      atr15m: 1.5,
      regime: 'TRENDING_UP',
      trend15m: 'BULLISH',
      trend1h: 'BULLISH',
      computedAt: baseTs,
    };

    const bullFlow = {
      symbol: 'SOLUSDT',
      windowMs: 60_000,
      aggressiveBuyVolume: 40000,
      aggressiveSellVolume: 10000,
      volumeDelta: 30000,
      tradeImbalance: 0.6,
      spreadBps: 1.5,
      orderbookImbalanceL5: 0.4,
      orderbookImbalanceL20: 0.3,
      bidDepthNotional: 80000,
      askDepthNotional: 40000,
      depthChangeRatio: 0.1,
      bidWalls: [],
      askWalls: [],
      suddenLiquidityRemoval: false,
      largeTradesCount: 2,
      absorptionScore: 0.2,
      marketImpactBpsPer10k: 1.5,
      priceResponseRatio: 0.2,
      capturedAt: baseTs,
    };

    const momSignal = evaluateStrategies({
      symbol: 'SOLUSDT',
      spec: SPEC,
      candles1m: c1m,
      candles5m: c5m,
      candles15m: c15m,
      liquidityMap: liqMap,
      orderflow: bullFlow,
      settings: { ...SETTINGS, enableLiquidityReversal: false },
      estimatedCostBps: 11.5,
      openInterestChangePct: 0.3,
      scoreFeatures: () => ({
        rawScore: 0.68,
        mlProbability: 0.68,
        calibratedProbability: 0.66,
        modelVersion: 'test-v1',
      }),
    });

    expect(momSignal).not.toBeNull();
    expect(momSignal?.strategy).toBe('MOMENTUM_HARVEST');
    expect(momSignal?.direction).toBe('LONG');

    // Liquidity Reversal sweep & reclaim test
    const sweepBars = makeCandles(34, baseTs, 60_000, 105, 0.0);
    const sweptLevelPrice = 106.0;
    sweepBars.push({
      openTime: baseTs + 34 * 60_000,
      closeTime: baseTs + 35 * 60_000 - 1,
      open: 105.7,
      high: 106.7, // swept well above 106.0
      low: 105.5,
      close: 105.65, // closed back below 106.0 (upper wick > 0.8)
      volume: 2200,
      quoteVolume: 230000,
      trades: 90,
      takerBuyBaseVolume: 700,
      takerBuyQuoteVolume: 74000,
      isClosed: true,
    });

    const revMap: LiquidityMap = {
      ...liqMap,
      atr1m: 0.4,
      regime: 'RANGING',
      trend15m: 'NEUTRAL',
      levels: [
        { type: 'EQH', timeframe: '15m', price: sweptLevelPrice, tolerance: 0.1, strength: 0.9, swept: false, label: 'EQH' },
        { type: 'EQL', timeframe: '15m', price: 102.0, tolerance: 0.1, strength: 0.9, swept: false, label: 'EQL' },
      ],
    };

    // Guard check: if aggressive buy imbalance > 0.22 without absorption, must reject breakout reversal
    const rejectedContinuation = evaluateStrategies({
      symbol: 'SOLUSDT',
      spec: SPEC,
      candles1m: sweepBars,
      candles5m: c5m,
      candles15m: c15m,
      liquidityMap: revMap,
      orderflow: { ...bullFlow, tradeImbalance: 0.45, absorptionScore: 0.1 },
      settings: { ...SETTINGS, enableMomentumHarvest: false },
      estimatedCostBps: 11,
      scoreFeatures: () => ({ rawScore: 0.7, mlProbability: 0.7, calibratedProbability: 0.69, modelVersion: 't' }),
    });
    expect(rejectedContinuation).toBeNull();

    // Valid bearish reversal with negative delta
    const validReversal = evaluateStrategies({
      symbol: 'SOLUSDT',
      spec: SPEC,
      candles1m: sweepBars,
      candles5m: c5m,
      candles15m: c15m,
      liquidityMap: revMap,
      orderflow: { ...bullFlow, tradeImbalance: -0.35, volumeDelta: -25000, absorptionScore: 0.6 },
      settings: { ...SETTINGS, enableMomentumHarvest: false },
      estimatedCostBps: 11,
      scoreFeatures: () => ({ rawScore: 0.7, mlProbability: 0.7, calibratedProbability: 0.69, modelVersion: 't' }),
    });
    expect(validReversal).not.toBeNull();
    expect(validReversal?.strategy).toBe('LIQUIDITY_REVERSAL');
    expect(validReversal?.direction).toBe('SHORT');
    expect(validReversal?.liquidityContext.sweptLevel?.swept).toBe(true);
  });

  it('enforces all independent Risk Engine safety vetoes, cost deductions & 2-leg splitting', () => {
    const now = Date.now();
    const book: OrderBookSnapshot = {
      symbol: 'SOLUSDT',
      lastUpdateId: 1,
      synced: true,
      bids: [{ price: 100, qty: 500 }],
      asks: [{ price: 100.02, qty: 500 }],
      bestBid: 100,
      bestAsk: 100.02,
      midPrice: 100.01,
      spreadBps: 2,
      updatedAt: now,
    };

    const baseAcct: AccountSnapshot = {
      connected: true,
      canTrade: true,
      canWithdraw: false,
      feeTier: 0,
      totalWalletBalance: 1000,
      availableBalance: 1000,
      totalUnrealizedProfit: 0,
      totalMarginBalance: 1000,
      totalMaintMargin: 0,
      totalInitialMargin: 0,
      sessionRealizedPnl: 0,
      cumulativeRealizedPnl: 0,
      lastSyncedAt: now,
    };

    const flow = new OrderFlowTracker().computeMetrics('SOLUSDT', book);
    const signal = makeBaseSignal(now, flow);
    const baseCtx = {
      account: baseAcct,
      settings: SETTINGS,
      openPositions: [],
      dailyRealizedPnl: 0,
      consecutiveLosses: 0,
      lastLossAt: 0,
      lastMarketUpdateAt: now,
      userStreamConnected: true,
      hasActiveOrderForSymbol: false,
    };

    // 1. Withdrawal permission enabled -> BLOCKED
    expect(
      evaluateRiskAndCosts(signal, SPEC, book, {
        ...baseCtx,
        account: { ...baseAcct, canWithdraw: true },
      }).approved
    ).toBe(false);

    // 2. Untrained ML (calibratedProbability === null) -> BLOCKED
    expect(
      evaluateRiskAndCosts({ ...signal, calibratedProbability: null, mlProbability: null }, SPEC, book, baseCtx)
        .rejectionReason
    ).toContain('No trained');

    // 3. Stale orderbook timestamp -> BLOCKED
    expect(
      evaluateRiskAndCosts(signal, SPEC, { ...book, updatedAt: now - 10_000 }, baseCtx).rejectionReason
    ).toMatch(/stale/i);

    // 4. Daily loss limit reached -> BLOCKED
    expect(
      evaluateRiskAndCosts(signal, SPEC, book, { ...baseCtx, dailyRealizedPnl: -35 }).rejectionReason
    ).toMatch(/daily loss limit/i);

    // 5. Consecutive loss cooldown -> BLOCKED
    expect(
      evaluateRiskAndCosts(signal, SPEC, book, {
        ...baseCtx,
        consecutiveLosses: 3,
        lastLossAt: now - 60_000,
      }).rejectionReason
    ).toMatch(/cooldown/i);

    // 6. Volatility spike > 2.5% 1m ATR -> BLOCKED
    expect(
      evaluateRiskAndCosts({ ...signal, atr1m: 3.0 }, SPEC, book, baseCtx).rejectionReason
    ).toMatch(/Abnormal market condition/i);

    // 7. Approved setup checks exact sizing + 2-leg split
    const approved = evaluateRiskAndCosts(signal, SPEC, book, baseCtx);
    expect(approved.approved).toBe(true);
    expect(approved.quantity).toBeGreaterThan(0);
    expect(approved.tp1Quantity + approved.tp2Quantity).toBeCloseTo(approved.quantity, 4);
    expect(approved.netRiskReward).toBeGreaterThan(1.3);
    expect(approved.totalEstimatedCost).toBeGreaterThan(0);
  });

  it('triggers conditioned time stop only when stalled and orderflow turns adverse', () => {
    const tracker = new OrderFlowTracker();
    const now = Date.now();
    tracker.recordAggTrade({
      symbol: 'SOLUSDT',
      aggTradeId: 1,
      price: 100,
      quantity: 50,
      notional: 5000,
      timestamp: now - 1000,
      isBuyerMaker: true,
    });
    const flow = tracker.computeMetrics('SOLUSDT', null);

    const res = shouldTriggerTimeStop({
      position: {
        symbol: 'SOLUSDT',
        direction: 'LONG',
        positionSide: 'BOTH',
        quantity: 10,
        entryPrice: 100,
        markPrice: 100.02,
        liquidationPrice: 90,
        leverage: 10,
        marginType: 'ISOLATED',
        initialMargin: 100,
        unrealizedPnl: 0.2,
        stopLossPrice: 99,
        tp1Filled: false,
        openedAt: now - 250_000,
      },
      orderflow: flow,
      timeStopSeconds: 200,
      now,
    });
    expect(res.trigger).toBe(true);
  });

  it('calibrates adaptive slippage EMA and computes close costs without double-counting top-of-book spread', () => {
    const calibrator = new ExecutionCostCalibrator();
    const ema1 = calibrator.recordSlippage('SOLUSDT', 100, 100.05); // 5 bps
    expect(ema1).toBeGreaterThan(1.0);
    expect(calibrator.getExpectedSlippageBps('SOLUSDT')).toBe(ema1);

    const book: OrderBookSnapshot = {
      symbol: 'SOLUSDT',
      lastUpdateId: 1,
      synced: true,
      bids: [{ price: 99.99, qty: 1000 }],
      asks: [{ price: 100.01, qty: 1000 }],
      bestBid: 99.99,
      bestAsk: 100.01,
      midPrice: 100.0,
      spreadBps: 2.0,
      updatedAt: Date.now(),
    };
    const closeCost = estimateRealCloseCost({
      direction: 'LONG',
      remainingNotional: 500,
      takerCommissionRate: 0.0005,
      book,
      adaptiveSlippageBps: 1.0,
    });
    expect(closeCost.exitFee).toBeCloseTo(0.25, 4);
    expect(closeCost.halfSpreadCost).toBeCloseTo(0.05, 4);
    expect(closeCost.walkImpactCost).toBeCloseTo(0, 4); // Full fill at top bid -> zero extra walk impact beyond half-spread!
    expect(closeCost.totalCloseCostBps).toBeCloseTo(7.0, 1); // 5 bps fee + 1 bps half spread + 1 bps slippage
  });
});
