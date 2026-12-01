import { describe, expect, it, vi } from 'vitest';
import type { BinanceFuturesRestClient } from '@/engine/binance/rest-client';
import { OrderExecutionManager } from '@/engine/execution/order-manager';
import { UniverseScanner } from '@/engine/scanner/universe-scanner';
import type {
  ContractSpec,
  OrderFlowMetrics,
  RiskEvaluation,
  SignalCandidate,
} from '@/engine/types';

function makeSpec(symbol: string, tickSizeStr = '0.01', stepSizeStr = '0.1'): ContractSpec {
  const tickSize = Number(tickSizeStr);
  const stepSize = Number(stepSizeStr);
  return {
    symbol,
    baseAsset: symbol.replace('USDT', ''),
    quoteAsset: 'USDT',
    contractType: 'PERPETUAL',
    status: 'TRADING',
    pricePrecision: 4,
    quantityPrecision: 2,
    tickSize,
    tickSizeStr,
    stepSize,
    stepSizeStr,
    minQty: stepSize,
    maxQty: 1_000_000,
    marketStepSize: stepSize,
    marketMinQty: stepSize,
    minNotional: 5,
    makerCommissionRate: 0.0002,
    takerCommissionRate: 0.0005,
    leverageBrackets: [
      { bracket: 1, initialLeverage: 25, notionalCap: 50000, notionalFloor: 0, maintMarginRatio: 0.01, cum: 0 },
    ],
    maxLeverage: 25,
    fundingRate: 0.0001,
    nextFundingTime: Date.now() + 3600_000,
    updatedAt: Date.now(),
  };
}

function makeSignal(): SignalCandidate {
  const now = Date.now();
  const flow: OrderFlowMetrics = {
    symbol: 'SOLUSDT',
    windowMs: 60_000,
    aggressiveBuyVolume: 10000,
    aggressiveSellVolume: 2000,
    volumeDelta: 8000,
    tradeImbalance: 0.66,
    spreadBps: 1.5,
    orderbookImbalanceL5: 0.3,
    orderbookImbalanceL20: 0.2,
    bidDepthNotional: 50000,
    askDepthNotional: 30000,
    depthChangeRatio: 0,
    bidWalls: [],
    askWalls: [],
    suddenLiquidityRemoval: false,
    largeTradesCount: 1,
    absorptionScore: 0.2,
    marketImpactBpsPer10k: 1.5,
    priceResponseRatio: 0,
    capturedAt: now,
  };
  return {
    id: '22222222-2222-2222-2222-222222222222',
    symbol: 'SOLUSDT',
    strategy: 'MOMENTUM_HARVEST',
    direction: 'LONG',
    entryPrice: 100,
    stopPrice: 99,
    tp1Price: 100.8,
    tp2Price: 102.0,
    candleCloseTime: now,
    atr1m: 0.4,
    marketRegime: 'TRENDING_UP',
    features: {
      return1m: 0.1,
      return5m: 0.3,
      return15m: 0.8,
      bodyRatio1m: 0.6,
      upperWickAtrRatio: 0.1,
      lowerWickAtrRatio: 0.1,
      atrPct1m: 0.4,
      volatilityRatio: 0.2,
      relativeVolume1m: 1.8,
      volumeDeltaRatio: 0.6,
      orderbookImbalanceL5: 0.3,
      orderbookImbalanceL20: 0.2,
      spreadBps: 1.5,
      nearestLiquidityDistAtr: 1.2,
      sweepDetected: 0,
      reclaimConfirmed: 0,
      trend15mScore: 1,
      trend1hScore: 1,
      momentumVelocity: 1.1,
      vwapDistanceAtr: 0.4,
      fundingRateBps: 1,
      openInterestChangePct: 0.2,
      marketRegimeCode: 1,
      estimatedCostBps: 11.5,
    },
    rawScore: 0.68,
    mlProbability: 0.68,
    calibratedProbability: 0.67,
    modelVersion: 'gbdt-test',
    liquidityContext: { vwap: 99.6, pdh: 103, pdl: 97, asianHigh: 101, asianLow: 98 },
    orderflow: flow,
    rationale: ['test entry'],
  };
}

const APPROVED_RISK: RiskEvaluation = {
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
  liquidationPrice: 90.5,
  stopDistancePct: 1,
  estimatedEntryFee: 0.5,
  estimatedExitFee: 0.5,
  bidAskSpreadCost: 0.15,
  expectedSlippageCost: 0.1,
  marketImpactCost: 0.1,
  estimatedFundingCost: 0.05,
  totalEstimatedCost: 1.4,
  totalEstimatedCostBps: 14,
  netExpectedProfit: 18,
  netRiskReward: 1.8,
  riskAmountUsdt: 10,
};

describe('UniverseScanner & OrderExecutionManager Lifecycles', () => {
  it('filters low-volume/halted contracts, scores spreads & optional low-nominal preference, and caches within TTL', async () => {
    const getTicker24hr = vi.fn(async () => [
      { symbol: 'BTCUSDT', lastPrice: 95000, priceChangePercent: 1.2, quoteVolume: 500_000_000 },
      { symbol: '1000PEPEUSDT', lastPrice: 0.015, priceChangePercent: 6.5, quoteVolume: 200_000_000 },
      { symbol: 'DEADUSDT', lastPrice: 1.0, priceChangePercent: 10, quoteVolume: 500_000 }, // below minQuoteVolume
      { symbol: 'PAUSEDUSDT', lastPrice: 2.0, priceChangePercent: 5, quoteVolume: 100_000_000 }, // status !== TRADING
    ]);
    const getPremiumIndex = vi.fn(async () => [
      { symbol: 'BTCUSDT', markPrice: 95000, lastFundingRate: 0.0001, nextFundingTime: 0 },
      { symbol: '1000PEPEUSDT', markPrice: 0.015, lastFundingRate: 0.0001, nextFundingTime: 0 },
    ]);

    const mockClient = { getTicker24hr, getPremiumIndex } as unknown as BinanceFuturesRestClient;
    const specs = new Map<string, ContractSpec>([
      ['BTCUSDT', makeSpec('BTCUSDT', '0.1', '0.001')],
      ['1000PEPEUSDT', makeSpec('1000PEPEUSDT', '0.000001', '1')],
      ['DEADUSDT', makeSpec('DEADUSDT')],
      ['PAUSEDUSDT', { ...makeSpec('PAUSEDUSDT'), status: 'CLOSE' }],
    ]);

    const scanner = new UniverseScanner(mockClient);
    const first = await scanner.scanUniverse(specs, {
      maxActiveSymbols: 5,
      minQuoteVolume24h: 10_000_000,
      preferLowNominalPrice: true,
    });

    expect(first.map((c) => c.symbol)).toContain('1000PEPEUSDT');
    expect(first.map((c) => c.symbol)).toContain('BTCUSDT');
    expect(first.map((c) => c.symbol)).not.toContain('DEADUSDT');
    expect(first.map((c) => c.symbol)).not.toContain('PAUSEDUSDT');
    expect(first[0].symbol).toBe('1000PEPEUSDT');

    // Second immediate call must return cached results without calling REST again
    const cached = await scanner.scanUniverse(specs, {
      maxActiveSymbols: 5,
      minQuoteVolume24h: 10_000_000,
      preferLowNominalPrice: true,
    });
    expect(cached).toHaveLength(first.length);
    expect(getTicker24hr).toHaveBeenCalledTimes(1);
  });

  it('executes entry with protective SL + TP1 + TP2, recovers uncertain network timeouts via clientOrderId, and moves SL to breakeven on TP1 fill', async () => {
    const placedOrders: Array<Record<string, unknown>> = [];
    let attemptCount = 0;

    const mockRest = {
      hasCredentials: () => true,
      setMarginType: vi.fn(async () => undefined),
      setLeverage: vi.fn(async () => ({ leverage: 10, maxNotionalValue: '50000' })),
      placeOrder: vi.fn(async (params: Record<string, unknown>) => {
        placedOrders.push(params);
        attemptCount++;
        // Simulate uncertain network timeout on first ENTRY attempt to test idempotent recovery
        if (attemptCount === 1 && params.type === 'MARKET') {
          throw new Error('ECONNRESET socket hang up');
        }
        return {
          orderId: 1000 + attemptCount,
          clientOrderId: String(params.newClientOrderId),
          symbol: String(params.symbol),
          status: params.type === 'MARKET' ? 'FILLED' : 'NEW',
          origQty: String(params.quantity ?? '10'),
          executedQty: params.type === 'MARKET' ? '10' : '0',
          avgPrice: params.type === 'MARKET' ? '100' : '0',
        };
      }),
      queryOrderByClientId: vi.fn(async (_sym: string, cid: string) => ({
        orderId: 1001,
        clientOrderId: cid,
        symbol: 'SOLUSDT',
        status: 'FILLED',
        origQty: '10',
        executedQty: '10',
        avgPrice: '100',
      })),
      cancelOrder: vi.fn(async () => undefined),
      cancelAllOpenOrders: vi.fn(async () => undefined),
      getPositionRisk: vi.fn(async () => []),
      getOpenOrders: vi.fn(async () => [
        {
          orderId: 1002,
          clientOrderId: 'NQS_22222222222222_SL',
          symbol: 'SOLUSDT',
          side: 'SELL',
          type: 'STOP_MARKET',
          origQty: 10,
          stopPrice: 99,
          price: 0,
          status: 'NEW',
          reduceOnly: true,
        },
      ]),
    } as unknown as BinanceFuturesRestClient;

    const manager = new OrderExecutionManager(mockRest);
    const spec = makeSpec('SOLUSDT');
    const signal = makeSignal();

    const res = await manager.executeEntry(signal, APPROVED_RISK, spec);
    expect(res.success).toBe(true);
    expect(res.orderId).toBe(1001);
    expect(mockRest.queryOrderByClientId).toHaveBeenCalledTimes(1);

    // Must have placed ENTRY + STOP_MARKET + TP1 + TP2
    const types = placedOrders.map((o) => o.type);
    expect(types).toContain('STOP_MARKET');
    expect(types.filter((t) => t === 'TAKE_PROFIT_MARKET')).toHaveLength(2);

    // Update mark price and verify MFE/MAE excursion tracking
    manager.updateMarkPrice('SOLUSDT', 101.0);
    manager.updateMarkPrice('SOLUSDT', 99.5);
    const pos = manager.getOpenPositions()[0];
    expect(pos.mfePct).toBeCloseTo(1.0, 2);
    expect(pos.maePct).toBeCloseTo(-0.5, 2);

    // Simulate TP1 fill -> cancels old orders and replaces SL at breakeven + fees + re-attaches TP2
    const prevCount = placedOrders.length;
    await manager.handleUserOrderUpdate(
      {
        symbol: 'SOLUSDT',
        clientOrderId: String(placedOrders.find((o) => String(o.newClientOrderId).endsWith('_TP1'))?.newClientOrderId),
        orderId: 2001,
        side: 'SELL',
        orderType: 'TAKE_PROFIT_MARKET',
        executionType: 'TRADE',
        orderStatus: 'FILLED',
        lastFilledQty: 5,
        cumulativeFilledQty: 5,
        lastFilledPrice: 100.8,
        averagePrice: 100.8,
        commission: 0.25,
        commissionAsset: 'USDT',
        tradeTime: Date.now(),
        tradeId: 9001,
        realizedProfit: 4.0,
        reduceOnly: true,
      },
      spec
    );

    expect(mockRest.cancelOrder).toHaveBeenCalledWith('SOLUSDT', 'NQS_22222222222222_SL');
    const newOrders = placedOrders.slice(prevCount);
    expect(newOrders.some((o) => String(o.newClientOrderId).endsWith('_BESL'))).toBe(true);
    expect(newOrders.some((o) => String(o.newClientOrderId).endsWith('_TP2'))).toBe(true);
    expect(manager.getOpenPositions()[0].tp1Filled).toBe(true);
  });

  it('triggers emergency position closure if protective STOP_MARKET placement fails after entry fills', async () => {
    const cancelAllOpenOrders = vi.fn(async () => undefined);
    const placeOrder = vi.fn(async (params: Record<string, unknown>) => {
      if (params.type === 'STOP_MARKET') {
        throw new Error('STOP_MARKET rejected by exchange');
      }
      return {
        orderId: 500,
        clientOrderId: String(params.newClientOrderId),
        symbol: String(params.symbol),
        status: 'FILLED',
        origQty: String(params.quantity ?? '10'),
        executedQty: '10',
        avgPrice: '100',
      };
    });

    const mockRest = {
      hasCredentials: () => true,
      setMarginType: vi.fn(async () => undefined),
      setLeverage: vi.fn(async () => ({ leverage: 10, maxNotionalValue: '50000' })),
      placeOrder,
      cancelAllOpenOrders,
    } as unknown as BinanceFuturesRestClient;

    const manager = new OrderExecutionManager(mockRest);
    const res = await manager.executeEntry(makeSignal(), APPROVED_RISK, makeSpec('SOLUSDT'));

    expect(res.success).toBe(false);
    expect(res.reason).toContain('Protective Stop Loss failed');
    expect(cancelAllOpenOrders).toHaveBeenCalledWith('SOLUSDT');
    // Entry (MARKET) + failed SL (STOP_MARKET) + emergency close (MARKET _EMG)
    const emgOrder = placeOrder.mock.calls.find((c) =>
      String(c[0].newClientOrderId).endsWith('_EMG')
    );
    expect(emgOrder).toBeDefined();
    expect(emgOrder?.[0].reduceOnly).toBe(true);
  });

  it('formats quantity cleanly with stepSize when closing position via closePositionMarket', async () => {
    const placeOrder = vi.fn(async (params: Record<string, unknown>) => ({
      orderId: 777,
      clientOrderId: String(params.newClientOrderId),
      symbol: String(params.symbol),
      status: 'FILLED',
      origQty: String(params.quantity),
      executedQty: String(params.quantity),
      avgPrice: '101',
    }));

    const mockRest = {
      hasCredentials: () => true,
      cancelAllOpenOrders: vi.fn(async () => undefined),
      placeOrder,
      getPositionRisk: vi.fn(async () => [
        {
          symbol: 'SOLUSDT',
          direction: 'LONG' as const,
          positionSide: 'BOTH' as const,
          quantity: 12.37,
          entryPrice: 100,
          markPrice: 101,
          liquidationPrice: 90,
          leverage: 10,
          marginType: 'ISOLATED' as const,
          initialMargin: 123,
          unrealizedPnl: 12.37,
        },
      ]),
      getOpenOrders: vi.fn(async () => []),
    } as unknown as BinanceFuturesRestClient;

    const manager = new OrderExecutionManager(mockRest);
    await manager.reconcileWithBinance();
    expect(manager.getOpenPositions()).toHaveLength(1);

    const spec = makeSpec('SOLUSDT', '0.01', '0.1');
    const closed = await manager.closePositionMarket('SOLUSDT', 'MANUAL_TEST', spec);
    expect(closed).toBe(true);
    expect(placeOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        symbol: 'SOLUSDT',
        side: 'SELL',
        type: 'MARKET',
        quantity: '12.3', // floored to 0.1 stepSize!
        reduceOnly: true,
      })
    );
  });
});
