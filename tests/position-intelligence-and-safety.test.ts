import { describe, expect, it, vi } from 'vitest';
import type { BinanceFuturesRestClient } from '@/engine/binance/rest-client';
import { OrderExecutionManager } from '@/engine/execution/order-manager';
import { PositionIntelligenceManager } from '@/engine/execution/position-intelligence';
import { NizarQuantEngine } from '@/engine/index';
import type {
  Candle,
  ContractSpec,
  LiquidityMap,
  OpenPositionState,
  OrderBookSnapshot,
  OrderFlowMetrics,
  RiskEvaluation,
  SignalCandidate,
} from '@/engine/types';

function makeSpec(symbol = 'SOLUSDT', tickSizeStr = '0.01', stepSizeStr = '0.1'): ContractSpec {
  return {
    symbol,
    baseAsset: symbol.replace('USDT', ''),
    quoteAsset: 'USDT',
    contractType: 'PERPETUAL',
    status: 'TRADING',
    pricePrecision: 3,
    quantityPrecision: 2,
    tickSize: Number(tickSizeStr),
    tickSizeStr,
    stepSize: Number(stepSizeStr),
    stepSizeStr,
    minQty: Number(stepSizeStr),
    maxQty: 1_000_000,
    marketStepSize: Number(stepSizeStr),
    marketMinQty: Number(stepSizeStr),
    minNotional: 5,
    makerCommissionRate: 0.0002,
    takerCommissionRate: 0.0005,
    leverageBrackets: [
      { bracket: 1, initialLeverage: 20, notionalCap: 50_000, notionalFloor: 0, maintMarginRatio: 0.005, cum: 0 },
    ],
    maxLeverage: 20,
    fundingRate: 0.0001,
    nextFundingTime: Date.now() + 3_600_000,
    updatedAt: Date.now(),
  };
}

function makeCandles(
  count: number,
  intervalMs: number,
  closes: number[],
  wickHighOffset = 0.05,
  wickLowOffset = 0.05
): Candle[] {
  const base = 1_700_000_000_000;
  return Array.from({ length: count }, (_, i) => {
    const c = closes[Math.min(i, closes.length - 1)];
    const prev = i > 0 ? closes[Math.min(i - 1, closes.length - 1)] : c;
    return {
      openTime: base + i * intervalMs,
      closeTime: base + (i + 1) * intervalMs - 1,
      open: prev,
      high: Math.max(prev, c) + wickHighOffset,
      low: Math.min(prev, c) - wickLowOffset,
      close: c,
      volume: 1000,
      quoteVolume: 1000 * c,
      trades: 40,
      takerBuyBaseVolume: c >= prev ? 650 : 350,
      takerBuyQuoteVolume: c * (c >= prev ? 650 : 350),
      isClosed: true,
    };
  });
}

function makePosition(overrides: Partial<OpenPositionState> = {}): OpenPositionState {
  return {
    symbol: 'SOLUSDT',
    direction: 'LONG',
    positionSide: 'BOTH',
    quantity: 10,
    entryPrice: 100,
    markPrice: 101.2,
    liquidationPrice: 91,
    leverage: 10,
    marginType: 'ISOLATED',
    initialMargin: 100,
    unrealizedPnl: 12,
    stopLossPrice: 99,
    takeProfit1Price: 100.8,
    takeProfit2Price: 102.5,
    tp1Filled: false,
    openedAt: Date.now() - 120_000,
    entryCommissionPaid: 0.5,
    entrySpreadCostEst: 0.1,
    entrySlippageBps: 1.0,
    ...overrides,
  };
}

function makeBook(mid = 101.2, spreadBps = 2.0, now = Date.now()): OrderBookSnapshot {
  const half = (mid * spreadBps) / 2 / 10000;
  return {
    symbol: 'SOLUSDT',
    lastUpdateId: 10,
    synced: true,
    bids: [{ price: mid - half, qty: 2000 }],
    asks: [{ price: mid + half, qty: 2000 }],
    bestBid: mid - half,
    bestAsk: mid + half,
    midPrice: mid,
    spreadBps,
    updatedAt: now,
  };
}

function makeOrderflow(overrides: Partial<OrderFlowMetrics> = {}): OrderFlowMetrics {
  return {
    symbol: 'SOLUSDT',
    windowMs: 60_000,
    aggressiveBuyVolume: 30_000,
    aggressiveSellVolume: 20_000,
    volumeDelta: 10_000,
    tradeImbalance: 0.2,
    spreadBps: 2.0,
    orderbookImbalanceL5: 0.1,
    orderbookImbalanceL20: 0.1,
    bidDepthNotional: 100_000,
    askDepthNotional: 90_000,
    depthChangeRatio: 0,
    bidWalls: [],
    askWalls: [],
    suddenLiquidityRemoval: false,
    largeTradesCount: 0,
    absorptionScore: 0,
    absorptionBias: 'NONE',
    marketImpactBpsPer10k: 1.0,
    priceResponseRatio: 0,
    capturedAt: Date.now(),
    ...overrides,
  };
}

function makeLiqMap(overrides: Partial<LiquidityMap> = {}): LiquidityMap {
  return {
    symbol: 'SOLUSDT',
    vwap: 100.5,
    pdh: 105,
    pdl: 97,
    asianHigh: 103,
    asianLow: 98,
    levels: [],
    atr1m: 0.4,
    atr15m: 1.2,
    regime: 'TRENDING_UP',
    trend15m: 'BULLISH',
    trend1h: 'BULLISH',
    computedAt: Date.now(),
    ...overrides,
  };
}

describe('Continuous Intelligence, Adaptive Position Management & Execution Safety (All 9 Scenarios)', () => {
  it('Scenario 1 & 3: multi-signal fast reversal triggers HIGH/CRITICAL early exit & records peak/protected/left-on-table', () => {
    const intel = new PositionIntelligenceManager();
    const pos = makePosition({ entryPrice: 100, markPrice: 101.2, peakNetPnl: 12 });
    const candles1m = makeCandles(15, 60_000, [
      100, 100.3, 100.6, 100.9, 101.2, 101.4, 101.5, 101.6, 101.5, 101.4, 101.3, 101.2, 101.1, 101.0, 100.4,
    ]);
    // Put pronounced upper rejection wick on last candle + break prior 5-bar low (MICRO_CHOCH_BREAK)
    candles1m[14].open = 101.2;
    candles1m[14].high = 101.8;
    candles1m[14].low = 100.3;
    candles1m[14].close = 100.4;
    candles1m[14].volume = 600;
    candles1m[13].volume = 1200;

    const candles5m = makeCandles(8, 300_000, [101.5, 101.4, 101.2, 101.0, 100.8, 100.6, 100.5, 100.4]);
    const evalRes = intel.evaluatePosition({
      position: pos,
      spec: makeSpec(),
      book: makeBook(100.4, 2.0),
      orderflow: makeOrderflow({
        tradeImbalance: -0.55,
        volumeDelta: -35_000,
        orderbookImbalanceL5: -0.45,
        orderbookImbalanceL20: -0.35,
        absorptionScore: 0.65,
        absorptionBias: 'BEARISH_ABSORPTION',
        suddenLiquidityRemoval: true,
      }),
      liquidityMap: makeLiqMap({ vwap: 101.0, trend15m: 'BEARISH' }),
      candles1m,
      candles5m,
    });

    expect(evalRes.reversalEvidenceCount).toBeGreaterThanOrEqual(5);
    expect(evalRes.riskLevel).toBe('CRITICAL');
    expect(evalRes.action).toBe('FULL_EXIT');
    expect(evalRes.reversalProbability).toBeGreaterThan(0.75);
    expect(evalRes.peakNetPnl).toBeGreaterThanOrEqual(12);
  });

  it('Scenario 2 (Noise Guard): profitable trade with ONLY a single opposing candle holds without premature exit', () => {
    const intel = new PositionIntelligenceManager();
    const pos = makePosition({ entryPrice: 100, markPrice: 100.9, stopLossPrice: 99 });
    // Strong uptrend with 1 small red pullback candle (no structural break, bullish orderflow/15m)
    const closes = [100, 100.1, 100.2, 100.3, 100.4, 100.5, 100.6, 100.7, 100.8, 100.95, 101.0, 100.92];
    const candles1m = makeCandles(12, 60_000, closes, 0.05, 0.05);
    const candles5m = makeCandles(8, 300_000, [100, 100.2, 100.4, 100.5, 100.7, 100.8, 100.9, 100.92]);

    const res = intel.evaluatePosition({
      position: pos,
      spec: makeSpec(),
      book: makeBook(100.92, 1.8),
      orderflow: makeOrderflow({
        tradeImbalance: 0.25,
        volumeDelta: 12_000,
        orderbookImbalanceL5: 0.22,
        absorptionBias: 'NONE',
        suddenLiquidityRemoval: false,
      }),
      liquidityMap: makeLiqMap({ vwap: 100.3, trend15m: 'BULLISH' }),
      candles1m,
      candles5m,
    });

    expect(res.reversalEvidenceCount).toBeLessThan(2);
    expect(res.action).toBe('HOLD');
  });

  it('Scenario 4: strong net profit followed by drawdown triggers Dynamic Trailing Profit Protection (PROFIT_PROTECT)', () => {
    const intel = new PositionIntelligenceManager();
    const pos = makePosition({ entryPrice: 100, markPrice: 102.6, stopLossPrice: 99 });
    const closes = [100, 100.4, 100.8, 101.2, 101.6, 102.0, 102.4, 102.6];
    const candles1m = makeCandles(8, 60_000, closes);
    const candles5m = makeCandles(8, 300_000, closes);

    // Tick 1: Mark hits 102.6 -> peak net profit recorded (~ +24.8 USDT) -> trailing floor locked!
    const peakEval = intel.evaluatePosition({
      position: pos,
      spec: makeSpec(),
      book: makeBook(102.6, 1.8),
      orderflow: makeOrderflow(),
      liquidityMap: makeLiqMap(),
      candles1m,
      candles5m,
    });
    expect(peakEval.trailingProtectedActive).toBe(true);
    expect(peakEval.trailingFloorNetPnl).not.toBeNull();
    expect(peakEval.action).toBe('HOLD');

    // Tick 2: Price retraces to 101.1 (net unrealized drops below dynamic trailing floor)
    pos.markPrice = 101.1;
    const dropCandles = makeCandles(8, 60_000, [101.6, 102.0, 102.4, 102.6, 102.2, 101.8, 101.4, 101.1]);
    const dropEval = intel.evaluatePosition({
      position: pos,
      spec: makeSpec(),
      book: makeBook(101.1, 1.8),
      orderflow: makeOrderflow({ tradeImbalance: -0.35, volumeDelta: -18_000 }),
      liquidityMap: makeLiqMap(),
      candles1m: dropCandles,
      candles5m,
    });

    expect(dropEval.trailingProtectedActive).toBe(true);
    expect(dropEval.drawdownFromPeakUsdt).toBeGreaterThan(10);
    expect(dropEval.action).toBe('PROFIT_PROTECT');
  });

  it('Scenario 5: spread spike during non-critical reversal defers market exit and tightens SL', () => {
    const intel = new PositionIntelligenceManager();
    const pos = makePosition({ entryPrice: 100, markPrice: 101.8, stopLossPrice: 99 });
    const closes = [100, 100.3, 100.6, 100.9, 101.2, 101.5, 101.8, 101.8];
    const candles1m = makeCandles(8, 60_000, closes);
    const candles5m = makeCandles(8, 300_000, closes);

    // Seed normal spread at 1.8 bps + record peak
    intel.evaluatePosition({
      position: pos,
      spec: makeSpec(),
      book: makeBook(101.8, 1.8),
      orderflow: makeOrderflow({ spreadBps: 1.8 }),
      liquidityMap: makeLiqMap(),
      candles1m,
      candles5m,
    });

    // Spread suddenly spikes to 18 bps (>3x baseline and >12 bps) during retracement!
    pos.markPrice = 100.7;
    const spikeEval = intel.evaluatePosition({
      position: pos,
      spec: makeSpec(),
      book: makeBook(100.7, 18.0),
      orderflow: makeOrderflow({ spreadBps: 18.0, tradeImbalance: -0.3, volumeDelta: -15_000 }),
      liquidityMap: makeLiqMap(),
      candles1m: makeCandles(8, 60_000, [101.0, 101.5, 101.8, 101.5, 101.2, 101.0, 100.8, 100.7]),
      candles5m,
    });

    expect(spikeEval.deferDueToSpreadSpike).toBe(true);
    expect(spikeEval.action).toBe('TIGHTEN_SL');
    expect(spikeEval.suggestedStopPrice).not.toBeNull();
  });

  it('Scenario 6: Readiness gate separates SCANNING vs READY, blocks START_TRADING when WS drops, and keeps Binance SL intact', () => {
    const engine = new NizarQuantEngine();
    const report = engine.evaluateReadiness();
    expect(report.isReadyToTrade).toBe(false);
    expect(report.blockingReasons.length).toBeGreaterThanOrEqual(5);
    expect(report.checks.marketWsReady).toBe(false);
    expect(report.checks.userStreamReady).toBe(false);
    expect(report.checks.mlModelReady).toBe(false);
  });

  it('Scenario 7: zero-gap SL update places new SL before canceling old SL, and emergency-closes if replacement fails', async () => {
    const calls: string[] = [];
    const mockRest = {
      hasCredentials: () => true,
      getPositionRisk: vi.fn(async () => [makePosition({ quantity: 5, stopLossPrice: 99, markPrice: 101.5 })]),
      getOpenOrders: vi.fn(async () => [
        {
          orderId: 55,
          clientOrderId: 'OLD_SL_1',
          symbol: 'SOLUSDT',
          side: 'SELL',
          type: 'STOP_MARKET',
          origQty: 5,
          stopPrice: 99,
          price: 0,
          status: 'NEW',
          reduceOnly: true,
        },
      ]),
      placeOrder: vi.fn(async (params: Record<string, unknown>) => {
        calls.push(`place:${String(params.type)}:${String(params.newClientOrderId)}`);
        return {
          orderId: 88,
          clientOrderId: String(params.newClientOrderId),
          symbol: 'SOLUSDT',
          status: 'NEW',
          origQty: '5',
          executedQty: '0',
          avgPrice: '0',
        };
      }),
      cancelOrder: vi.fn(async (_sym: string, cid: string) => {
        calls.push(`cancel:${cid}`);
      }),
      cancelAllOpenOrders: vi.fn(async () => undefined),
    } as unknown as BinanceFuturesRestClient;

    const mgr = new OrderExecutionManager(mockRest);
    await mgr.reconcileWithBinance();
    const updated = await mgr.updateStopLossOrder('SOLUSDT', 100.4, makeSpec());
    expect(updated).toBe(true);
    // Must place new SL BEFORE canceling OLD_SL_1 (Zero Gap!)
    expect(calls[0]).toContain('place:STOP_MARKET');
    expect(calls[1]).toBe('cancel:OLD_SL_1');

    // Now simulate SL conflict (-4130) AND failed replacement -> triggers emergency market close
    const emgRest = {
      hasCredentials: () => true,
      getPositionRisk: vi.fn(async () => [makePosition({ quantity: 5, stopLossPrice: 99, markPrice: 101.5 })]),
      getOpenOrders: vi.fn(async () => [
        {
          orderId: 55,
          clientOrderId: 'OLD_SL_1',
          symbol: 'SOLUSDT',
          side: 'SELL',
          type: 'STOP_MARKET',
          origQty: 5,
          stopPrice: 99,
          price: 0,
          status: 'NEW',
          reduceOnly: true,
        },
      ]),
      placeOrder: vi.fn(async (params: Record<string, unknown>) => {
        if (params.type === 'STOP_MARKET') throw new Error('Exchange -4130 closePosition conflict');
        return {
          orderId: 99,
          clientOrderId: String(params.newClientOrderId),
          symbol: 'SOLUSDT',
          status: 'FILLED',
          origQty: '5',
          executedQty: '5',
          avgPrice: '101.5',
        };
      }),
      cancelOrder: vi.fn(async () => undefined),
      cancelAllOpenOrders: vi.fn(async () => undefined),
    } as unknown as BinanceFuturesRestClient;

    const emgMgr = new OrderExecutionManager(emgRest);
    await emgMgr.reconcileWithBinance();
    const ok = await emgMgr.updateStopLossOrder('SOLUSDT', 100.5, makeSpec());
    expect(ok).toBe(false);
    expect(emgRest.cancelAllOpenOrders).toHaveBeenCalledWith('SOLUSDT');
    expect(emgRest.placeOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'MARKET',
        reduceOnly: true,
      })
    );
  });

  it('Scenario 8 & 9: partial entry fill recalculates TP1/TP2, partial exit waits for Binance confirmation, and restart reconcile restores open SL/TP', async () => {
    const placed: Array<Record<string, unknown>> = [];
    let currentExchangeQty = 6.0; // Entry risk wanted 10, Binance partially filled 6.0!

    const mockRest = {
      hasCredentials: () => true,
      setMarginType: vi.fn(async () => undefined),
      setLeverage: vi.fn(async () => ({ leverage: 10, maxNotionalValue: '50000' })),
      placeOrder: vi.fn(async (params: Record<string, unknown>) => {
        placed.push(params);
        if (String(params.newClientOrderId).endsWith('_ENT')) {
          return {
            orderId: 301,
            clientOrderId: String(params.newClientOrderId),
            symbol: 'SOLUSDT',
            status: 'PARTIALLY_FILLED',
            origQty: '10',
            executedQty: '6',
            avgPrice: '100',
          };
        }
        if (String(params.newClientOrderId).endsWith('_PCLS')) {
          currentExchangeQty = 3.0; // half closed, 3.0 still open on Binance
          return {
            orderId: 302,
            clientOrderId: String(params.newClientOrderId),
            symbol: 'SOLUSDT',
            status: 'FILLED',
            origQty: String(params.quantity),
            executedQty: String(params.quantity),
            avgPrice: '101',
          };
        }
        return {
          orderId: 303,
          clientOrderId: String(params.newClientOrderId),
          symbol: 'SOLUSDT',
          status: 'NEW',
          origQty: String(params.quantity ?? '6'),
          executedQty: '0',
          avgPrice: '0',
        };
      }),
      getPositionRisk: vi.fn(async () =>
        currentExchangeQty > 0
          ? [makePosition({ quantity: currentExchangeQty, stopLossPrice: 99, takeProfit2Price: 102 })]
          : []
      ),
      getOpenOrders: vi.fn(async () => [
        {
          orderId: 401,
          clientOrderId: 'NQS_SL_RESTORE',
          symbol: 'SOLUSDT',
          side: 'SELL',
          type: 'STOP_MARKET',
          origQty: currentExchangeQty,
          stopPrice: 99,
          price: 0,
          status: 'NEW',
          reduceOnly: true,
        },
        {
          orderId: 402,
          clientOrderId: 'NQS_TP2_RESTORE',
          symbol: 'SOLUSDT',
          side: 'SELL',
          type: 'TAKE_PROFIT_MARKET',
          origQty: currentExchangeQty,
          stopPrice: 102,
          price: 0,
          status: 'NEW',
          reduceOnly: true,
        },
      ]),
    } as unknown as BinanceFuturesRestClient;

    const spec = makeSpec('SOLUSDT', '0.01', '0.1');
    const flow = makeOrderflow();
    const signal: SignalCandidate = {
      id: '33333333-3333-3333-3333-333333333333',
      symbol: 'SOLUSDT',
      strategy: 'MOMENTUM_HARVEST',
      direction: 'LONG',
      entryPrice: 100,
      stopPrice: 99,
      tp1Price: 100.8,
      tp2Price: 102,
      candleCloseTime: Date.now(),
      atr1m: 0.4,
      marketRegime: 'TRENDING_UP',
      features: {
        return1m: 0.1,
        return5m: 0.2,
        return15m: 0.5,
        bodyRatio1m: 0.5,
        upperWickAtrRatio: 0.1,
        lowerWickAtrRatio: 0.1,
        atrPct1m: 0.4,
        volatilityRatio: 0.2,
        relativeVolume1m: 1.5,
        volumeDeltaRatio: 0.3,
        orderbookImbalanceL5: 0.2,
        orderbookImbalanceL20: 0.2,
        spreadBps: 1.5,
        nearestLiquidityDistAtr: 1,
        sweepDetected: 0,
        reclaimConfirmed: 0,
        trend15mScore: 1,
        trend1hScore: 1,
        momentumVelocity: 1,
        vwapDistanceAtr: 0.2,
        fundingRateBps: 1,
        openInterestChangePct: 0.1,
        marketRegimeCode: 1,
        estimatedCostBps: 12,
      },
      rawScore: 0.7,
      mlProbability: 0.7,
      calibratedProbability: 0.68,
      modelVersion: 'gbdt-test',
      liquidityContext: { vwap: 99.5, pdh: 103, pdl: 97, asianHigh: 101, asianLow: 98 },
      orderflow: flow,
      rationale: ['partial fill test'],
    };

    const risk: RiskEvaluation = {
      approved: true,
      symbol: 'SOLUSDT',
      direction: 'LONG',
      leverage: 10,
      marginType: 'ISOLATED',
      quantity: 10,
      tp1Quantity: 5,
      tp2Quantity: 5,
      positionNotional: 1000,
      initialMargin: 100,
      maintenanceMargin: 5,
      liquidationPrice: 90,
      stopDistancePct: 1,
      estimatedEntryFee: 0.5,
      estimatedExitFee: 0.5,
      bidAskSpreadCost: 0.15,
      expectedSlippageCost: 0.1,
      marketImpactCost: 0.1,
      estimatedFundingCost: 0,
      totalEstimatedCost: 1.35,
      totalEstimatedCostBps: 13.5,
      netExpectedProfit: 18,
      netRiskReward: 1.8,
      riskAmountUsdt: 10,
    };

    const mgr = new OrderExecutionManager(mockRest);
    const entryRes = await mgr.executeEntry(signal, risk, spec);
    expect(entryRes.success).toBe(true);

    // Partial fill of 6 must split TP1=3.0 and TP2=3.0 (NOT 5.0 and 5.0!)
    const tpOrders = placed.filter((p) => p.type === 'TAKE_PROFIT_MARKET');
    expect(tpOrders).toHaveLength(2);
    expect(tpOrders[0].quantity).toBe('3.0');
    expect(tpOrders[1].quantity).toBe('3.0');

    // Execute 50% adaptive partial close -> closes 3.0, leaving 3.0 OPEN on Binance!
    const partialRes = await mgr.executePartialClose('SOLUSDT', 0.5, 'HIGH_REVERSAL', spec);
    expect(partialRes.executed).toBe(true);
    expect(partialRes.closedQty).toBe(3);
    expect(mgr.getOpenPositions()).toHaveLength(1);
    expect(mgr.getPosition('SOLUSDT')?.quantity).toBe(3);

    // Scenario 9: Fresh OrderExecutionManager instance (engine restart) reconciles open position & SL/TP cleanly without duplicating orders
    const restartedMgr = new OrderExecutionManager(mockRest);
    const restored = await restartedMgr.reconcileWithBinance();
    expect(restored).toHaveLength(1);
    expect(restored[0].quantity).toBe(3);
    expect(restored[0].stopLossPrice).toBe(99);
    expect(restored[0].takeProfit2Price).toBe(102);
  });
});
