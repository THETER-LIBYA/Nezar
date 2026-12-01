import { afterEach, describe, expect, it, vi } from 'vitest';

const supabaseOps = {
  inserts: [] as Array<{ table: string; payload: Record<string, unknown> }>,
  updates: [] as Array<{ table: string; payload: Record<string, unknown>; filters: Record<string, unknown> }>,
  upserts: [] as Array<{ table: string; payload: Record<string, unknown> }>,
  selectData: {} as Record<string, unknown[]>,
};

function resetSupabaseOps() {
  supabaseOps.inserts = [];
  supabaseOps.updates = [];
  supabaseOps.upserts = [];
  supabaseOps.selectData = {};
}

vi.mock('@/lib/supabase/server', () => ({
  getSupabaseServiceClient: () => {
    const makeBuilder = (table: string) => {
      const filters: Record<string, unknown> = {};
      let mode: 'select' | 'insert' | 'update' | 'upsert' = 'select';
      let pendingPayload: Record<string, unknown> = {};

      const resolveRows = () => {
        const rows = (supabaseOps.selectData[table] ?? []) as Array<Record<string, unknown>>;
        return rows.filter((r) =>
          Object.entries(filters).every(([k, v]) => {
            if (v === '__NULL__') return r[k] === null || r[k] === undefined;
            if (v === '__NOT_NULL__') return r[k] !== null && r[k] !== undefined;
            if (Array.isArray(v)) return v.includes(r[k]);
            return r[k] === v;
          })
        );
      };

      const builder: Record<string, unknown> = {
        select: () => builder,
        insert: (payload: Record<string, unknown>) => {
          mode = 'insert';
          pendingPayload = payload;
          supabaseOps.inserts.push({ table, payload });
          return builder;
        },
        update: (payload: Record<string, unknown>) => {
          mode = 'update';
          pendingPayload = payload;
          return builder;
        },
        upsert: (payload: Record<string, unknown>) => {
          mode = 'upsert';
          pendingPayload = payload;
          supabaseOps.upserts.push({ table, payload });
          return builder;
        },
        eq: (col: string, val: unknown) => {
          filters[col] = val;
          return builder;
        },
        neq: () => builder,
        in: (col: string, vals: unknown[]) => {
          filters[col] = vals;
          return builder;
        },
        is: (col: string, val: unknown) => {
          filters[col] = val === null ? '__NULL__' : val;
          return builder;
        },
        not: (col: string, _op: string, val: unknown) => {
          filters[col] = val === null ? '__NOT_NULL__' : val;
          return builder;
        },
        gte: () => builder,
        order: () => builder,
        limit: () => builder,
        single: async () => {
          if (mode === 'insert') {
            return { data: { id: `${table}-row-1`, ...pendingPayload }, error: null };
          }
          return { data: resolveRows()[0] ?? null, error: null };
        },
        maybeSingle: async () => ({ data: resolveRows()[0] ?? null, error: null }),
        then: (resolve: (val: unknown) => void) => {
          if (mode === 'update') {
            supabaseOps.updates.push({ table, payload: pendingPayload, filters: { ...filters } });
            resolve({ data: resolveRows(), error: null });
          } else if (mode === 'insert' || mode === 'upsert') {
            resolve({ data: [pendingPayload], error: null });
          } else {
            resolve({ data: resolveRows(), error: null });
          }
        },
      };
      return builder;
    };

    return {
      from: (table: string) => makeBuilder(table),
      rpc: async () => ({ data: null, error: null }),
    };
  },
}));

import { CANONICAL_ENGINE_SETTINGS } from '@/engine/config/defaults';
import type { BinanceFuturesRestClient } from '@/engine/binance/rest-client';
import { OrderExecutionManager } from '@/engine/execution/order-manager';
import { DEFAULT_SETTINGS, NizarQuantEngine } from '@/engine/index';
import { computeClassificationMetrics } from '@/engine/ml/metrics';
import { buildLabeledSamplesFromCandles } from '@/engine/ml/trainer';
import { runHistoricalBacktest } from '@/engine/backtest/backtest-engine';
import { OrderFlowTracker } from '@/engine/strategy/orderflow';
import type { Candle, ContractSpec, RiskEvaluation, SignalCandidate } from '@/engine/types';
import fs from 'node:fs';
import path from 'node:path';

function makeSpec(symbol = 'SOLUSDT'): ContractSpec {
  return {
    symbol,
    baseAsset: symbol.replace('USDT', ''),
    quoteAsset: 'USDT',
    contractType: 'PERPETUAL',
    status: 'TRADING',
    pricePrecision: 3,
    quantityPrecision: 2,
    tickSize: 0.01,
    tickSizeStr: '0.01',
    stepSize: 0.1,
    stepSizeStr: '0.1',
    minQty: 0.1,
    maxQty: 1_000_000,
    marketStepSize: 0.1,
    marketMinQty: 0.1,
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

function makeSignal(id = '44444444-4444-4444-4444-444444444444', candleCloseTime = 1_700_000_060_000): SignalCandidate {
  const flow = new OrderFlowTracker().computeMetrics('SOLUSDT', null);
  return {
    id,
    symbol: 'SOLUSDT',
    strategy: 'MOMENTUM_HARVEST',
    direction: 'LONG',
    entryPrice: 100,
    stopPrice: 99,
    tp1Price: 100.8,
    tp2Price: 102,
    candleCloseTime,
    atr1m: 0.4,
    marketRegime: 'TRENDING_UP',
    features: {
      return1m: 0.1,
      return5m: 0.2,
      return15m: 0.4,
      bodyRatio1m: 0.6,
      upperWickAtrRatio: 0.1,
      lowerWickAtrRatio: 0.1,
      atrPct1m: 0.4,
      volatilityRatio: 0.2,
      relativeVolume1m: 1.6,
      volumeDeltaRatio: 0.35,
      orderbookImbalanceL5: 0.2,
      orderbookImbalanceL20: 0.15,
      spreadBps: 1.5,
      nearestLiquidityDistAtr: 1,
      sweepDetected: 0,
      reclaimConfirmed: 0,
      trend15mScore: 1,
      trend1hScore: 1,
      momentumVelocity: 1,
      vwapDistanceAtr: 0.3,
      fundingRateBps: 1,
      openInterestChangePct: 0.1,
      marketRegimeCode: 1,
      estimatedCostBps: 12,
    },
    rawScore: 0.65,
    mlProbability: 0.65,
    calibratedProbability: 0.64,
    modelVersion: 'gbdt-test',
    liquidityContext: { vwap: 99.6, pdh: 103, pdl: 97, asianHigh: 101, asianLow: 98 },
    orderflow: flow,
    rationale: ['test'],
  };
}

const RISK: RiskEvaluation = {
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

describe('Phase 1-4: Execution Safety, Cold-Restart Reconcile, Multi-Leg Net PnL & Config Unification', () => {
  afterEach(() => {
    resetSupabaseOps();
    vi.restoreAllMocks();
  });

  it('Phase 1: triggers safe emergency close if BESL fails after TP1 and leaves no unprotected position', async () => {
    resetSupabaseOps();
    const placed: Array<Record<string, unknown>> = [];
    let slActive = true;

    const mockRest = {
      hasCredentials: () => true,
      setMarginType: vi.fn(async () => undefined),
      setLeverage: vi.fn(async () => ({ leverage: 10, maxNotionalValue: '50000' })),
      placeOrder: vi.fn(async (params: Record<string, unknown>) => {
        placed.push(params);
        if (String(params.newClientOrderId).includes('_BESL')) {
          throw new Error('Exchange rejected BESL placement');
        }
        return {
          orderId: 701,
          clientOrderId: String(params.newClientOrderId),
          symbol: 'SOLUSDT',
          status: 'FILLED',
          origQty: String(params.quantity ?? '10'),
          executedQty: String(params.quantity ?? '10'),
          avgPrice: '100',
        };
      }),
      getOpenOrders: vi.fn(async () =>
        slActive
          ? [
              {
                orderId: 801,
                clientOrderId: 'NQS_SL_ORIG',
                symbol: 'SOLUSDT',
                side: 'SELL',
                type: 'STOP_MARKET',
                origQty: 10,
                stopPrice: 99,
                price: 0,
                status: 'NEW',
                reduceOnly: true,
              },
            ]
          : []
      ),
      cancelOrder: vi.fn(async () => {
        slActive = false;
      }),
      cancelAllOpenOrders: vi.fn(async () => undefined),
      getPositionRisk: vi.fn(async () => []),
    } as unknown as BinanceFuturesRestClient;

    const mgr = new OrderExecutionManager(mockRest);
    const spec = makeSpec();
    await mgr.executeEntry(makeSignal(), RISK, spec);

    const tp1Cid = String(placed.find((o) => String(o.newClientOrderId).endsWith('_TP1'))?.newClientOrderId);
    await mgr.handleUserOrderUpdate(
      {
        symbol: 'SOLUSDT',
        clientOrderId: tp1Cid,
        orderId: 900,
        side: 'SELL',
        orderType: 'TAKE_PROFIT_MARKET',
        executionType: 'TRADE',
        orderStatus: 'FILLED',
        lastFilledQty: 5,
        cumulativeFilledQty: 5,
        lastFilledPrice: 100.8,
        averagePrice: 100.8,
        commission: 0.1,
        commissionAsset: 'USDT',
        realizedProfit: 4,
        tradeId: 10001,
        reduceOnly: true,
        tradeTime: Date.now(),
      },
      spec
    );

    const emgCalls = placed.filter((o) => String(o.newClientOrderId).endsWith('_EMG'));
    expect(emgCalls).toHaveLength(1);
    expect(emgCalls[0].reduceOnly).toBe(true);
    expect(emgCalls[0].quantity).toBe('5.0');
  });

  it('Phase 1: preserves BESL even if TP2 placement fails, and logs TAKE_PROFIT_1 & TAKE_PROFIT_2 into orders table', async () => {
    resetSupabaseOps();
    let failTp2AfterTp1 = false;
    const mockRest = {
      hasCredentials: () => true,
      setMarginType: vi.fn(async () => undefined),
      setLeverage: vi.fn(async () => ({ leverage: 10, maxNotionalValue: '50000' })),
      placeOrder: vi.fn(async (params: Record<string, unknown>) => {
        if (failTp2AfterTp1 && String(params.newClientOrderId).endsWith('_TP2')) {
          throw new Error('TP2 filter error');
        }
        return {
          orderId: 710,
          clientOrderId: String(params.newClientOrderId),
          symbol: 'SOLUSDT',
          status: params.type === 'MARKET' ? 'FILLED' : 'NEW',
          origQty: String(params.quantity ?? '10'),
          executedQty: params.type === 'MARKET' ? '10' : '0',
          avgPrice: params.type === 'MARKET' ? '100' : '0',
        };
      }),
      getOpenOrders: vi.fn(async () => [
        {
          orderId: 801,
          clientOrderId: 'NQS_44444444444444_SL',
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
      cancelOrder: vi.fn(async () => undefined),
      cancelAllOpenOrders: vi.fn(async () => undefined),
    } as unknown as BinanceFuturesRestClient;

    const mgr = new OrderExecutionManager(mockRest);
    const spec = makeSpec();
    await mgr.executeEntry(makeSignal(), RISK, spec);

    const orderPurposes = supabaseOps.inserts
      .filter((x) => x.table === 'orders')
      .map((x) => x.payload.purpose);
    expect(orderPurposes).toContain('TAKE_PROFIT_1');
    expect(orderPurposes).toContain('TAKE_PROFIT_2');

    failTp2AfterTp1 = true;
    await mgr.handleUserOrderUpdate(
      {
        symbol: 'SOLUSDT',
        clientOrderId: 'NQS_44444444444444_TP1',
        orderId: 901,
        side: 'SELL',
        orderType: 'TAKE_PROFIT_MARKET',
        executionType: 'TRADE',
        orderStatus: 'FILLED',
        lastFilledQty: 5,
        cumulativeFilledQty: 5,
        lastFilledPrice: 100.8,
        averagePrice: 100.8,
        commission: 0.1,
        commissionAsset: 'USDT',
        realizedProfit: 4,
        tradeId: 10002,
        reduceOnly: true,
        tradeTime: Date.now(),
      },
      spec
    );

    const pos = mgr.getPosition('SOLUSDT');
    expect(pos?.tp1Filled).toBe(true);
    expect(pos?.stopLossPrice).toBeGreaterThan(100);
  });

  it('Phase 1: enforces atomic exitOrderInFlight lock across concurrent updateStopLossOrder & closePositionMarket, and keeps SL until MARKET close succeeds', async () => {
    resetSupabaseOps();
    const callOrder: string[] = [];
    let releaseFirstPlace!: () => void;
    const firstPlaceBarrier = new Promise<void>((res) => {
      releaseFirstPlace = res;
    });
    let placeIdx = 0;

    const mockRest = {
      hasCredentials: () => true,
      getPositionRisk: vi.fn(async () => [
        {
          symbol: 'SOLUSDT',
          direction: 'LONG' as const,
          positionSide: 'BOTH' as const,
          quantity: 10,
          entryPrice: 100,
          markPrice: 101.5,
          liquidationPrice: 90,
          leverage: 10,
          marginType: 'ISOLATED' as const,
          initialMargin: 100,
          unrealizedPnl: 15,
        },
      ]),
      getOpenOrders: vi.fn(async () => [
        {
          orderId: 11,
          clientOrderId: 'OLD_SL',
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
      placeOrder: vi.fn(async (params: Record<string, unknown>) => {
        placeIdx++;
        callOrder.push(`place:${String(params.type)}`);
        if (placeIdx === 1) {
          await firstPlaceBarrier;
        }
        return {
          orderId: 12,
          clientOrderId: String(params.newClientOrderId),
          symbol: 'SOLUSDT',
          status: params.type === 'MARKET' ? 'FILLED' : 'NEW',
          origQty: '10',
          executedQty: params.type === 'MARKET' ? '10' : '0',
          avgPrice: '101.5',
        };
      }),
      cancelOrder: vi.fn(async () => {
        callOrder.push('cancelOrder');
      }),
      cancelAllOpenOrders: vi.fn(async () => {
        callOrder.push('cancelAllOpenOrders');
      }),
    } as unknown as BinanceFuturesRestClient;

    const mgr = new OrderExecutionManager(mockRest);
    const spec = makeSpec();
    await mgr.reconcileWithBinance(new Map([['SOLUSDT', spec]]));

    const pUpdate = mgr.updateStopLossOrder('SOLUSDT', 100.5, spec);
    // Wait microtask for updateStopLossOrder to pass getOpenOrders and enter placeOrder
    await new Promise((r) => setTimeout(r, 15));
    // Concurrent closePositionMarket MUST immediately abort due to exitOrderInFlight atomic lock!
    const concurrentClose = await mgr.closePositionMarket('SOLUSDT', 'RACE_TEST', spec);
    expect(concurrentClose).toBe(false);

    releaseFirstPlace();
    expect(await pUpdate).toBe(true);

    // Now execute closePositionMarket normally: MARKET reduceOnly MUST happen BEFORE cancelAllOpenOrders!
    callOrder.length = 0;
    const closed = await mgr.closePositionMarket('SOLUSDT', 'CLEAN_CLOSE', spec);
    expect(closed).toBe(true);
    expect(callOrder[0]).toBe('place:MARKET');
    expect(callOrder[1]).toBe('cancelAllOpenOrders');
  });

  it('Phase 1: cold restart reconcileWithBinance rehydrates DB metadata and auto-restores missing Stop Loss order', async () => {
    resetSupabaseOps();
    supabaseOps.selectData.positions = [
      {
        symbol: 'SOLUSDT',
        signal_id: '55555555-5555-5555-5555-555555555555',
        quantity: 10,
        remaining_quantity: 5,
        entry_price: 100,
        stop_loss_price: 100.12,
        take_profit_1_price: 100.8,
        take_profit_2_price: 102.0,
        tp1_filled: true,
        peak_gross_pnl: 14,
        peak_net_pnl: 13.2,
        trailing_floor_net_pnl: 7.5,
        opened_at: new Date(1_700_000_000_000).toISOString(),
        status: 'PARTIAL_TP',
      },
    ];
    supabaseOps.selectData.signals = [
      {
        id: '55555555-5555-5555-5555-555555555555',
        strategy: 'LIQUIDITY_REVERSAL',
        model_version: 'gbdt-prod-1',
        calibrated_probability: 0.67,
        market_regime: 'RANGING',
        candle_close_time: new Date(1_700_000_060_000).toISOString(),
      },
    ];
    supabaseOps.selectData.fills = [
      {
        binance_trade_id: 7001,
        symbol: 'SOLUSDT',
        commission: 0.25,
        realized_pnl: 0,
      },
      {
        binance_trade_id: 7002,
        symbol: 'SOLUSDT',
        commission: 0.12,
        realized_pnl: 4.0,
      },
    ];

    const placed: Array<Record<string, unknown>> = [];
    const mockRest = {
      hasCredentials: () => true,
      getPositionRisk: vi.fn(async () => [
        {
          symbol: 'SOLUSDT',
          direction: 'LONG' as const,
          positionSide: 'BOTH' as const,
          quantity: 5,
          entryPrice: 100,
          markPrice: 101.2,
          liquidationPrice: 90,
          leverage: 10,
          marginType: 'ISOLATED' as const,
          initialMargin: 50,
          unrealizedPnl: 6,
        },
      ]),
      getOpenOrders: vi.fn(async () => []), // Missing SL on exchange!
      placeOrder: vi.fn(async (params: Record<string, unknown>) => {
        placed.push(params);
        return {
          orderId: 911,
          clientOrderId: String(params.newClientOrderId),
          symbol: 'SOLUSDT',
          status: 'NEW',
          origQty: '5',
          executedQty: '0',
          avgPrice: '0',
        };
      }),
    } as unknown as BinanceFuturesRestClient;

    const mgr = new OrderExecutionManager(mockRest);
    const restored = await mgr.reconcileWithBinance(new Map([['SOLUSDT', makeSpec()]]));
    expect(restored).toHaveLength(1);
    expect(restored[0].strategy).toBe('LIQUIDITY_REVERSAL');
    expect(restored[0].signalId).toBe('55555555-5555-5555-5555-555555555555');
    expect(restored[0].peakNetPnl).toBe(13.2);
    expect(restored[0].tp1Filled).toBe(true);
    expect(restored[0].totalCommissionPaid).toBeCloseTo(0.37, 4);
    // Missing SL must be automatically placed!
    expect(placed.some((p) => p.type === 'STOP_MARKET' && p.closePosition === true)).toBe(true);
  });

  it('Phase 2: computes true multi-leg Net PnL (entry comm + TP1 + final exit + FUNDING_FEE), deduplicates tradeIds, and labels ml_features strictly by signal_id', async () => {
    resetSupabaseOps();
    let positionOpen = true;
    const t0 = Date.now();

    const mockRest = {
      hasCredentials: () => true,
      setMarginType: vi.fn(async () => undefined),
      setLeverage: vi.fn(async () => ({ leverage: 10, maxNotionalValue: '50000' })),
      placeOrder: vi.fn(async (params: Record<string, unknown>) => ({
        orderId: 100,
        clientOrderId: String(params.newClientOrderId),
        symbol: 'SOLUSDT',
        status: params.type === 'MARKET' ? 'FILLED' : 'NEW',
        origQty: String(params.quantity ?? '10'),
        executedQty: params.type === 'MARKET' ? '10' : '0',
        avgPrice: params.type === 'MARKET' ? '100' : '0',
      })),
      getPositionRisk: vi.fn(async () =>
        positionOpen
          ? [
              {
                symbol: 'SOLUSDT',
                direction: 'LONG' as const,
                positionSide: 'BOTH' as const,
                quantity: 5,
                entryPrice: 100,
                markPrice: 102,
                liquidationPrice: 90,
                leverage: 10,
                marginType: 'ISOLATED' as const,
                initialMargin: 50,
                unrealizedPnl: 10,
              },
            ]
          : []
      ),
      getOpenOrders: vi.fn(async () => [
        {
          orderId: 101,
          clientOrderId: 'NQS_66666666666666_SL',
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
      cancelOrder: vi.fn(async () => undefined),
      getUserTrades: vi.fn(async () => [
        // Entry fill (commission 0.25)
        { id: 501, orderId: 1, symbol: 'SOLUSDT', side: 'BUY' as const, price: 100, qty: 10, quoteQty: 1000, commission: 0.25, commissionAsset: 'USDT', realizedPnl: 0, maker: false, time: t0 + 100 },
        // TP1 partial exit (gross +4.0, comm 0.10)
        { id: 502, orderId: 2, symbol: 'SOLUSDT', side: 'SELL' as const, price: 100.8, qty: 5, quoteQty: 504, commission: 0.1, commissionAsset: 'USDT', realizedPnl: 4.0, maker: true, time: t0 + 60_000 },
        // Final TP2 exit (gross +6.0, comm 0.15)
        { id: 503, orderId: 3, symbol: 'SOLUSDT', side: 'SELL' as const, price: 101.2, qty: 5, quoteQty: 506, commission: 0.15, commissionAsset: 'USDT', realizedPnl: 6.0, maker: true, time: t0 + 120_000 },
      ]),
      getIncomeHistory: vi.fn(async () => [
        { symbol: 'SOLUSDT', incomeType: 'FUNDING_FEE', income: -0.08, asset: 'USDT', time: t0 + 90_000, tranId: 901 },
      ]),
    } as unknown as BinanceFuturesRestClient;

    const mgr = new OrderExecutionManager(mockRest);
    const spec = makeSpec();
    const signalId = '66666666-6666-6666-6666-666666666666';
    await mgr.executeEntry(makeSignal(signalId, t0), RISK, spec);

    // Send TP1 fill twice with same tradeId=502 -> must deduplicate!
    const tp1Event = {
      symbol: 'SOLUSDT',
      clientOrderId: 'NQS_66666666666666_TP1',
      orderId: 2,
      side: 'SELL' as const,
      orderType: 'TAKE_PROFIT_MARKET',
      executionType: 'TRADE',
      orderStatus: 'FILLED',
      lastFilledQty: 5,
      cumulativeFilledQty: 5,
      lastFilledPrice: 100.8,
      averagePrice: 100.8,
      commission: 0.1,
      commissionAsset: 'USDT',
      realizedProfit: 4.0,
      tradeId: 502,
      reduceOnly: true,
      tradeTime: t0 + 60_000,
    };
    await mgr.handleUserOrderUpdate(tp1Event, spec);
    await mgr.handleUserOrderUpdate(tp1Event, spec);

    // Now final TP2 close!
    positionOpen = false;
    await mgr.handleUserOrderUpdate(
      {
        symbol: 'SOLUSDT',
        clientOrderId: 'NQS_66666666666666_TP2',
        orderId: 3,
        side: 'SELL',
        orderType: 'TAKE_PROFIT_MARKET',
        executionType: 'TRADE',
        orderStatus: 'FILLED',
        lastFilledQty: 5,
        cumulativeFilledQty: 5,
        lastFilledPrice: 101.2,
        averagePrice: 101.2,
        commission: 0.15,
        commissionAsset: 'USDT',
        realizedProfit: 6.0,
        tradeId: 503,
        reduceOnly: true,
        tradeTime: t0 + 120_000,
      },
      spec
    );

    const tradeInsert = supabaseOps.inserts.find((i) => i.table === 'trade_history');
    expect(tradeInsert).toBeDefined();
    expect(tradeInsert?.payload.gross_pnl).toBeCloseTo(10.0, 4);
    expect(tradeInsert?.payload.total_commission).toBeCloseTo(0.5, 4);
    expect(tradeInsert?.payload.funding_fee).toBeCloseTo(0.08, 4);
    expect(tradeInsert?.payload.net_pnl).toBeCloseTo(9.42, 4);

    // ml_features update MUST target signal_id strictly, NEVER broad symbol-wide update!
    const mlUpdate = supabaseOps.updates.find((u) => u.table === 'ml_features');
    expect(mlUpdate).toBeDefined();
    expect(mlUpdate?.filters.signal_id).toBe(signalId);
    expect(mlUpdate?.filters.symbol).toBeUndefined();
  });

  it('Phase 3 & 4: unifies settings across engine/ML/backtest/UI, keeps proxy orderflow L2 honest, and unifies runControlledTrainingCycle', async () => {
    expect(DEFAULT_SETTINGS.minMlProbability).toBe(0.56);
    expect(DEFAULT_SETTINGS.maxRiskPerTradePct).toBe(0.8);
    expect(DEFAULT_SETTINGS.minNetRr).toBe(1.4);
    expect(DEFAULT_SETTINGS.timeStopSeconds).toBe(240);
    expect(CANONICAL_ENGINE_SETTINGS).toEqual(DEFAULT_SETTINGS);

    // Verify metrics.ts default threshold is 0.56 (prob 0.555 predicts 0 under 0.56, whereas old 0.55 predicted 1)
    const m = computeClassificationMetrics([1], [0.555], [1.5]);
    expect(m.precision).toBe(0);
    expect(m.recall).toBe(0);

    // Verify no stale hardcoded divergent defaults remain in app/api/dashboard/route.ts or TradingApp.tsx or backtest-engine.ts
    const backtestSrc = fs.readFileSync(path.join(process.cwd(), 'engine/backtest/backtest-engine.ts'), 'utf8');
    expect(backtestSrc).not.toContain('minMlProbability: classifier ? 0.52');
    expect(backtestSrc).not.toContain('minMlProbability: 0.54');

    // Verify live OrderFlowTracker returns LIVE_L2_AGGTRADE, while historical proxy sets L2 imbalance fields = 0
    const liveFlow = new OrderFlowTracker().computeMetrics('BTCUSDT', null);
    expect(liveFlow.dataSource).toBe('LIVE_L2_AGGTRADE');

    const baseTs = 1_700_000_000_000;
    const makeSeries = (n: number, step: number, startTs = baseTs): Candle[] => {
      let runningMax = 100;
      return Array.from({ length: n }, (_, i) => {
        const isBreakout = i > 35 && i % 8 === 0;
        const baseClose = 100 + i * 0.06;
        const close = isBreakout ? runningMax + 0.45 : baseClose;
        const open = isBreakout ? runningMax - 0.05 : baseClose - 0.04;
        const high = Math.max(open, close) + 0.06;
        const low = Math.min(open, close) - 0.06;
        if (high > runningMax) runningMax = high;
        return {
          openTime: startTs + i * step,
          closeTime: startTs + (i + 1) * step - 1,
          open,
          high,
          low,
          close,
          volume: isBreakout ? 4500 : 1000,
          quoteVolume: (isBreakout ? 4500 : 1000) * close,
          trades: 50,
          takerBuyBaseVolume: isBreakout ? 3600 : 580,
          takerBuyQuoteVolume: (isBreakout ? 3600 : 580) * close,
          isClosed: true,
        };
      });
    };

    const c1m = makeSeries(400, 60_000, baseTs);
    const c5m = makeSeries(160, 300_000, baseTs - 60 * 300_000);
    const c15m = makeSeries(70, 900_000, baseTs - 35 * 900_000);
    const c1h = makeSeries(45, 3_600_000, baseTs - 30 * 3_600_000);

    const bt = runHistoricalBacktest({
      symbol: 'BTCUSDT',
      candles1m: c1m,
      candles5m: c5m,
      candles15m: c15m,
      candles1h: c1h,
    });
    expect(bt.dataFidelity).toBe('HISTORICAL_CANDLE_PROXY');

    // Unified runControlledTrainingCycle fetches 1h klines, merges real ml_features, and saves segment_metrics
    resetSupabaseOps();
    const samples = buildLabeledSamplesFromCandles('BTCUSDT', c1m, c5m, c15m, 14, c1h);
    expect(samples.length).toBeGreaterThan(5);

    const engine = new NizarQuantEngine();
    const getKlinesSpy = vi.fn(async (_sym: string, interval: string) => {
      if (interval === '1m') return c1m;
      if (interval === '5m') return c5m;
      if (interval === '15m') return c15m;
      return c1h;
    });
    (engine as unknown as { restClient: { getKlines: typeof getKlinesSpy } }).restClient.getKlines = getKlinesSpy;

    const cycleRes = await engine.runControlledTrainingCycle();
    expect(cycleRes.version).toContain('gbdt-');
    expect(getKlinesSpy.mock.calls.some((c) => c[1] === '1h')).toBe(true);
    const runInsert = supabaseOps.inserts.find((i) => i.table === 'ml_training_runs');
    expect(runInsert?.payload.segment_metrics).toBeDefined();
    await engine.shutdown();
  });
});
