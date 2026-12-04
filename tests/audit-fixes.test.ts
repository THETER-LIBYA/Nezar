import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mockSupabase = vi.hoisted(() => ({
  getSupabaseServiceClient: vi.fn(() => null as unknown),
  isSupabaseServerConfigured: vi.fn(() => false),
}));

const mockExchangeResolver = vi.hoisted(() => ({
  parseExchangeId: vi.fn((raw?: string | null) => (raw === 'mexc' ? 'mexc' : 'binance')),
  resolveServerExchangeClient: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => mockSupabase);
vi.mock('@/lib/server/exchange-resolver', () => mockExchangeResolver);

import { GET as getSession, POST as postSession, DELETE as deleteSession } from '@/app/api/auth/session/route';
import { GET as getDashboard } from '@/app/api/dashboard/route';
import { POST as postSettings } from '@/app/api/settings/route';
import { POST as postMl } from '@/app/api/ml/route';
import { POST as postEngineControl } from '@/app/api/engine/control/route';
import { POST as postPush } from '@/app/api/push/route';
import {
  _resetClaimedAdminForTests,
  claimInitialOperatorPasscode,
  OPERATOR_SESSION_COOKIE,
  verifyOperatorPasscode,
} from '@/lib/server/operator-auth';
import { MexcFuturesRestClient } from '@/engine/mexc/rest-client';
import { BinanceFuturesRestClient } from '@/engine/binance/rest-client';
import { AutonomousPaperTradingManager } from '@/engine/paper/paper-trader';
import { OrderFlowTracker } from '@/engine/strategy/orderflow';
import { dispatchNotification } from '@/engine/notifications/push-service';
import { NizarQuantEngine } from '@/engine/index';
import type { ContractSpec, OrderBookSnapshot, SignalCandidate } from '@/engine/types';
import { resolveCanonicalSettings } from '@/engine/config/defaults';
import { fetchRealHistoricalKlines } from '@/engine/data/binance-public-data';
import { fitPlattScaler } from '@/engine/ml/gbdt';
import { computePSI } from '@/engine/ml/metrics';

function buildSpec(symbol: string, exchangeId: 'binance' | 'mexc' = 'binance'): ContractSpec {
  return {
    exchangeId,
    symbol,
    baseAsset: symbol.replace(/_?USDT$/, ''),
    quoteAsset: 'USDT',
    contractType: 'PERPETUAL',
    status: 'TRADING',
    contractSize: 1,
    pricePrecision: 4,
    quantityPrecision: 3,
    tickSize: 0.01,
    tickSizeStr: '0.01',
    stepSize: 0.01,
    stepSizeStr: '0.01',
    minQty: 0.01,
    maxQty: 100000,
    marketStepSize: 0.01,
    marketMinQty: 0.01,
    minNotional: 5,
    makerCommissionRate: 0.0002,
    takerCommissionRate: 0.0005,
    leverageBrackets: [],
    maxLeverage: 20,
    fundingRate: 0,
    nextFundingTime: 0,
    updatedAt: Date.now(),
  };
}

function buildBook(symbol: string, mid: number): OrderBookSnapshot {
  return {
    symbol,
    lastUpdateId: 1,
    bids: [{ price: mid - 0.01, qty: 100 }],
    asks: [{ price: mid + 0.01, qty: 100 }],
    bestBid: mid - 0.01,
    bestAsk: mid + 0.01,
    midPrice: mid,
    spreadBps: 2,
    synced: true,
    updatedAt: Date.now(),
  };
}

function buildSignal(symbol: string, direction: 'LONG' | 'SHORT', entry: number): SignalCandidate {
  const stop = direction === 'LONG' ? entry * 0.99 : entry * 1.01;
  const tp1 = direction === 'LONG' ? entry * 1.012 : entry * 0.988;
  const tp2 = direction === 'LONG' ? entry * 1.025 : entry * 0.975;
  return {
    id: `sig-${symbol}-${Date.now()}`,
    symbol,
    strategy: 'MOMENTUM_HARVEST',
    direction,
    entryPrice: entry,
    stopPrice: stop,
    tp1Price: tp1,
    tp2Price: tp2,
    candleCloseTime: Date.now(),
    atr1m: entry * 0.004,
    marketRegime: direction === 'LONG' ? 'TRENDING_UP' : 'TRENDING_DOWN',
    features: {
      return1m: 0.002,
      return5m: 0.005,
      return15m: 0.01,
      bodyRatio1m: 0.65,
      upperWickAtrRatio: 0.2,
      lowerWickAtrRatio: 0.15,
      atrPct1m: 0.004,
      volatilityRatio: 1.2,
      relativeVolume1m: 1.8,
      volumeDeltaRatio: 0.42,
      orderbookImbalanceL5: 0.35,
      orderbookImbalanceL20: 0.25,
      spreadBps: 2,
      nearestLiquidityDistAtr: 1.1,
      sweepDetected: 0,
      reclaimConfirmed: 0,
      trend15mScore: direction === 'LONG' ? 1 : -1,
      trend1hScore: direction === 'LONG' ? 1 : -1,
      momentumVelocity: 0.8,
      vwapDistanceAtr: 0.5,
      fundingRateBps: 1,
      openInterestChangePct: 1.2,
      marketRegimeCode: 1,
      estimatedCostBps: 12,
    },
    rawScore: 0.72,
    mlProbability: 0.72,
    calibratedProbability: 0.7,
    modelVersion: 'test-v1',
    liquidityContext: {
      vwap: entry * 0.998,
      pdh: entry * 1.03,
      pdl: entry * 0.97,
      asianHigh: entry * 1.015,
      asianLow: entry * 0.985,
    },
    orderflow: {
      symbol,
      windowMs: 60000,
      dataSource: 'LIVE_L2_AGGTRADE',
      aggressiveBuyVolume: 50000,
      aggressiveSellVolume: 20000,
      volumeDelta: 30000,
      tradeImbalance: 0.42,
      spreadBps: 2,
      orderbookImbalanceL5: 0.35,
      orderbookImbalanceL20: 0.25,
      bidDepthNotional: 100000,
      askDepthNotional: 60000,
      depthChangeRatio: 0,
      bidWalls: [],
      askWalls: [],
      suddenLiquidityRemoval: false,
      largeTradesCount: 2,
      absorptionScore: 0,
      marketImpactBpsPer10k: 2,
      priceResponseRatio: 1,
      capturedAt: Date.now(),
    },
    rationale: ['Test signal'],
  };
}

describe('Deep Audit Fixes Verification', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.clearAllMocks();
    mockSupabase.getSupabaseServiceClient.mockReturnValue(null);
    delete process.env.DASHBOARD_ACCESS_KEY;
    delete process.env.ENGINE_URL;
    delete process.env.ENGINE_API_KEY;
    _resetClaimedAdminForTests();
  });

  it('MEXC adapter sends top-level array on planorder cancel, preserves fractional vol, and passes direction/marginType on leverage', async () => {
    const fetchCalls: Array<{ url: string; method?: string; body?: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      fetchCalls.push({
        url,
        method: init?.method,
        body: typeof init?.body === 'string' ? init.body : undefined,
      });

      if (url.includes('/api/v1/contract/ping')) {
        return new Response(JSON.stringify({ success: true, code: 0, data: Date.now() }), { status: 200 });
      }
      if (url.includes('/api/v1/private/position/change_leverage')) {
        return new Response(JSON.stringify({ success: true, code: 0, data: null }), { status: 200 });
      }
      if (url.includes('/api/v1/private/order/create')) {
        return new Response(JSON.stringify({ success: true, code: 0, data: { orderId: 9911 } }), { status: 200 });
      }
      if (url.includes('/api/v1/private/order/external/')) {
        return new Response(
          JSON.stringify({
            success: true,
            code: 0,
            data: { orderId: 9911, externalOid: 'cid-frac', symbol: 'ETH_USDT', vol: 0.25, dealVol: 0.25, dealAvgPrice: 2500, state: 3 },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/api/v1/private/order/list/open_orders')) {
        return new Response(JSON.stringify({ success: true, code: 0, data: [] }), { status: 200 });
      }
      if (url.includes('/api/v1/private/stoporder/list/orders')) {
        return new Response(
          JSON.stringify({
            success: true,
            code: 0,
            data: [
              {
                id: 778899,
                externalOid: 'SL_CID_1',
                symbol: 'ETH_USDT',
                side: 4,
                orderType: 5,
                vol: 0.25,
                triggerPrice: 2450,
                price: 2450,
                state: 1,
                createTime: Date.now(),
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.includes('/api/v1/private/planorder/cancel')) {
        return new Response(JSON.stringify({ success: true, code: 0, data: null }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true, code: 0, data: [] }), { status: 200 });
    }) as typeof fetch;

    const client = new MexcFuturesRestClient({ apiKey: 'mexc-key-1234', apiSecret: 'mexc-secret-5678' });

    await client.setLeverage('ETHUSDT', 12, undefined, 'SHORT', 'CROSSED');
    const levCall = fetchCalls.find((c) => c.url.includes('/change_leverage'));
    expect(levCall).toBeDefined();
    expect(JSON.parse(levCall!.body!)).toEqual({
      symbol: 'ETH_USDT',
      leverage: 12,
      openType: 2,
      positionType: 2,
    });

    await client.placeOrder({
      symbol: 'ETH_USDT',
      side: 'BUY',
      direction: 'LONG',
      type: 'MARKET',
      quantity: '0.25',
      leverage: 10,
      marginType: 'ISOLATED',
      newClientOrderId: 'cid-frac',
    });
    const orderCall = fetchCalls.find((c) => c.url.includes('/order/create'));
    expect(JSON.parse(orderCall!.body!).vol).toBe(0.25);

    await client.cancelOrder('ETH_USDT', 'SL_CID_1');
    const cancelCall = fetchCalls.find((c) => c.url.includes('/planorder/cancel'));
    expect(cancelCall).toBeDefined();
    const parsedCancelBody = JSON.parse(cancelCall!.body!);
    expect(Array.isArray(parsedCancelBody)).toBe(true);
    expect(parsedCancelBody).toEqual([{ symbol: 'ETH_USDT', orderId: '778899' }]);
  });

  it('Binance adapter syncs Hedge Mode and avoids incompatible reduceOnly/quantity params on Hedge & closePosition orders', async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);

      if (url.includes('/fapi/v1/time')) {
        return new Response(JSON.stringify({ serverTime: Date.now() }), { status: 200 });
      }
      if (url.includes('/fapi/v1/positionSide/dual')) {
        return new Response(JSON.stringify({ dualSidePosition: true }), { status: 200 });
      }
      if (url.includes('/fapi/v2/account')) {
        return new Response(
          JSON.stringify({
            canTrade: true,
            canWithdraw: true,
            feeTier: 0,
            totalWalletBalance: '250',
            availableBalance: '200',
          }),
          { status: 200 }
        );
      }
      if (url.includes('/sapi/v1/account/apiRestrictions')) {
        return new Response(
          JSON.stringify({ ipRestrict: true, enableReading: true, enableFutures: true, enableWithdrawals: false }),
          { status: 200 }
        );
      }
      if (url.includes('/fapi/v1/order')) {
        return new Response(
          JSON.stringify({
            orderId: 551,
            clientOrderId: 'cid-hedge',
            symbol: 'BTCUSDT',
            status: 'NEW',
            origQty: '0.01',
            executedQty: '0',
            avgPrice: '0',
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ip: '1.2.3.4' }), { status: 200 });
    }) as typeof fetch;

    const client = new BinanceFuturesRestClient({ apiKey: 'bin-key-1234', apiSecret: 'bin-sec-5678' });
    const verify = await client.verifyCredentialsAndPermissions();
    expect(verify.valid).toBe(true);
    expect(client.getCapabilities()?.positionMode).toBe('HEDGE');

    await client.placeOrder({
      symbol: 'BTCUSDT',
      side: 'SELL',
      direction: 'LONG',
      type: 'MARKET',
      quantity: '0.01',
      reduceOnly: true,
      newClientOrderId: 'hedge-close-1',
    });

    const hedgeOrderUrl = requestedUrls.find((u) => u.includes('/fapi/v1/order') && u.includes('hedge-close-1'));
    expect(hedgeOrderUrl).toBeDefined();
    const hedgeParams = new URL(hedgeOrderUrl!).searchParams;
    expect(hedgeParams.get('positionSide')).toBe('LONG');
    expect(hedgeParams.get('reduceOnly')).toBeNull();

    await client.placeOrder({
      symbol: 'BTCUSDT',
      side: 'SELL',
      direction: 'LONG',
      type: 'STOP_MARKET',
      quantity: '0.01',
      stopPrice: '60000',
      closePosition: true,
      reduceOnly: true,
      newClientOrderId: 'sl-close-pos-1',
    });

    const slUrl = requestedUrls.find((u) => u.includes('/fapi/v1/order') && u.includes('sl-close-pos-1'));
    expect(slUrl).toBeDefined();
    const slParams = new URL(slUrl!).searchParams;
    expect(slParams.get('closePosition')).toBe('true');
    expect(slParams.get('quantity')).toBeNull();
    expect(slParams.get('reduceOnly')).toBeNull();
  });

  it('AutonomousPaperTradingManager maintains strict double-entry balances, cumulative TP1+SL outcomes, and clean Supabase schema payloads', async () => {
    const insertedTrades: Array<Record<string, unknown>> = [];
    let mlFallbackMatched = false;

    mockSupabase.getSupabaseServiceClient.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'paper_positions') {
          return {
            upsert: vi.fn(async () => ({ error: null })),
            update: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })),
            delete: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })),
          };
        }
        if (table === 'paper_accounts') {
          return {
            upsert: vi.fn(async () => ({ error: null })),
          };
        }
        if (table === 'paper_trades') {
          return {
            insert: vi.fn(async (row: Record<string, unknown>) => {
              insertedTrades.push(row);
              return { error: null };
            }),
          };
        }
        if (table === 'ml_features') {
          return {
            upsert: vi.fn(async () => ({ error: null })),
            update: vi.fn(() => {
              let usedSignalId = false;
              const chain = {
                eq: vi.fn((col: string) => {
                  if (col === 'signal_id') usedSignalId = true;
                  return chain;
                }),
                is: vi.fn(() => chain),
                gte: vi.fn(async () => {
                  mlFallbackMatched = true;
                  return { error: null };
                }),
                select: vi.fn(async () => ({
                  // Simulate no match on signal_id so fallback path runs
                  data: usedSignalId ? [] : [{ id: 'row-1' }],
                  error: null,
                })),
                then: (resolve: (v: unknown) => void) => {
                  mlFallbackMatched = true;
                  resolve({ error: null });
                },
              };
              return chain;
            }),
          };
        }
        return { upsert: vi.fn(async () => ({ error: null })) };
      }),
    });

    const paper = new AutonomousPaperTradingManager('binance', 1000);
    const spec = buildSpec('SOLUSDT');
    const settings = resolveCanonicalSettings();
    const signal = buildSignal('SOLUSDT', 'LONG', 100);
    const book = buildBook('SOLUSDT', 100);

    const pos = await paper.evaluateSignalEntry({ signal, spec, book, settings });
    expect(pos).not.toBeNull();

    const acctAfterEntry = paper.getAccountSnapshot();
    expect(acctAfterEntry.walletBalance).toBeCloseTo(acctAfterEntry.availableBalance + pos!.initialMargin, 5);
    expect(acctAfterEntry.walletBalance).toBeLessThan(1000); // entryFee deducted

    // Trigger TP1 (partial 50% closed in profit, BE SL moved slightly above entry)
    await paper.onPriceTick('SOLUSDT', signal.tp1Price * 1.001, spec, 240);
    const openAfterTp1 = paper.getOpenPositions()[0];
    expect(openAfterTp1.tp1Filled).toBe(true);

    const acctAfterTp1 = paper.getAccountSnapshot();
    expect(acctAfterTp1.walletBalance).toBeCloseTo(
      acctAfterTp1.availableBalance + openAfterTp1.initialMargin,
      5
    );

    // Hit breakeven stop on second half -> combined trade is net positive overall because TP1 locked > fees
    const closed = await paper.onPriceTick('SOLUSDT', openAfterTp1.stopLossPrice - 0.01, spec, 240);
    expect(closed).not.toBeNull();
    expect(closed!.netPnl).toBeGreaterThan(0);
    expect(closed!.outcome).toBe('WIN');
    expect(closed!.exitReason).toBe('BREAKEVEN_STOP');

    const acctAfterClose = paper.getAccountSnapshot();
    expect(acctAfterClose.availableBalance).toBeCloseTo(acctAfterClose.walletBalance, 5);
    expect(acctAfterClose.walletBalance).toBeCloseTo(1000 + closed!.netPnl, 4);

    expect(insertedTrades.length).toBe(1);
    expect(insertedTrades[0]).not.toHaveProperty('signal_id');
    expect(insertedTrades[0].outcome).toBe('WIN');
    expect(mlFallbackMatched).toBe(true);
  });

  it('Notification exchange tagging, OrderFlow pruning, and Engine control & TTL safeguards work cleanly', async () => {
    const insertedNotifs: Array<Record<string, unknown>> = [];
    mockSupabase.getSupabaseServiceClient.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'notifications') {
          return {
            insert: vi.fn(async (row: Record<string, unknown>) => {
              insertedNotifs.push(row);
              return { error: null };
            }),
          };
        }
        const queryChain = {
          eq: vi.fn(() => queryChain),
          order: vi.fn(() => queryChain),
          limit: vi.fn(() => queryChain),
          maybeSingle: vi.fn(async () => ({ data: null, error: null })),
          then: (resolve: (v: unknown) => void) => resolve({ data: [], error: null }),
        };
        return {
          upsert: vi.fn(async () => ({ error: null })),
          insert: vi.fn(async () => ({ error: null })),
          update: vi.fn(() => queryChain),
          select: vi.fn(() => queryChain),
        };
      }),
    });

    const notifRes = await dispatchNotification({
      exchangeId: 'mexc',
      eventType: 'TRADE_ENTRY',
      severity: 'INFO',
      title: 'MEXC Entry',
      body: 'Opened MEXC order',
    });
    expect(notifRes.stored).toBe(true);
    expect(insertedNotifs[0].exchange_id).toBe('mexc');

    const tracker = new OrderFlowTracker();
    tracker.recordAggTrade({
      symbol: 'STALEUSDT',
      aggTradeId: 1,
      price: 10,
      quantity: 5,
      notional: 50,
      isBuyerMaker: false,
      timestamp: Date.now(),
    });
    tracker.recordAggTrade({
      symbol: 'KEEPUSDT',
      aggTradeId: 2,
      price: 20,
      quantity: 5,
      notional: 100,
      isBuyerMaker: false,
      timestamp: Date.now(),
    });
    tracker.pruneSymbols(new Set(['KEEPUSDT']));
    expect(tracker.computeMetrics('STALEUSDT', null).aggressiveBuyVolume).toBe(0);
    expect(tracker.computeMetrics('KEEPUSDT', null).aggressiveBuyVolume).toBe(100);

    const engine = new NizarQuantEngine({ exchangeId: 'binance', startHttpServer: false });
    try {
      const reloadSettings = await engine.handleControlAction('RELOAD_SETTINGS');
      expect(reloadSettings.status).toBe(200);
      expect(reloadSettings.body.ok).toBe(true);

      const reloadModel = await engine.handleControlAction('RELOAD_MODEL');
      expect(reloadModel.status).toBe(200);
      expect(reloadModel.body.ok).toBe(true);

      const closeMissing = await engine.handleControlAction('CLOSE_POSITION', { symbol: 'BTCUSDT' });
      expect(closeMissing.status).toBe(404);

      const internal = engine as unknown as {
        bestSignal: SignalCandidate | null;
        bestSignalCapturedAt: number;
      };
      internal.bestSignal = buildSignal('BTCUSDT', 'LONG', 65000);
      internal.bestSignalCapturedAt = Date.now() - 4 * 60_000; // older than 3m TTL
      const statePayload = engine.buildStatePayload();
      expect(statePayload.bestSignal).toBeNull();
    } finally {
      await engine.shutdown();
    }
  });

  it('Operator auth enforces 401/403 CSRF, supports session tokens/cookies, first-run claim, and syncs engine on settings/ml actions', async () => {
    process.env.DASHBOARD_ACCESS_KEY = 'MasterOperatorPass2026!';
    process.env.ENGINE_URL = 'https://engine.railway.test';
    process.env.ENGINE_API_KEY = 'railway-shared-secret';

    // 1. Unauthenticated requests blocked with 401
    const unauthDash = await getDashboard(new NextRequest('http://localhost/api/dashboard'));
    expect(unauthDash.status).toBe(401);

    const unauthSettings = await postSettings(
      new NextRequest('http://localhost/api/settings', {
        method: 'POST',
        body: JSON.stringify({ maxLeveragePolicy: 5 }),
      })
    );
    expect(unauthSettings.status).toBe(401);

    const unauthMl = await postMl(
      new NextRequest('http://localhost/api/ml', {
        method: 'POST',
        body: JSON.stringify({ action: 'ROLLBACK', targetVersion: 'v1' }),
      })
    );
    expect(unauthMl.status).toBe(401);

    const unauthControl = await postEngineControl(
      new NextRequest('http://localhost/api/engine/control', {
        method: 'POST',
        body: JSON.stringify({ action: 'STOP_TRADING' }),
      })
    );
    expect(unauthControl.status).toBe(401);

    const unauthPush = await postPush(
      new NextRequest('http://localhost/api/push', {
        method: 'POST',
        body: JSON.stringify({ action: 'SEND_TEST' }),
      })
    );
    expect(unauthPush.status).toBe(401);

    // 2. Wrong passcode rejected
    const badLogin = await postSession(
      new NextRequest('http://localhost/api/auth/session', {
        method: 'POST',
        body: JSON.stringify({ action: 'LOGIN', passcode: 'WrongPasscode' }),
      })
    );
    expect(badLogin.status).toBe(401);

    // 3. Valid passcode sets session cookie & returns bearer token
    const goodLogin = await postSession(
      new NextRequest('http://localhost/api/auth/session', {
        method: 'POST',
        body: JSON.stringify({ action: 'LOGIN', passcode: 'MasterOperatorPass2026!' }),
      })
    );
    expect(goodLogin.status).toBe(200);
    const loginJson = (await goodLogin.json()) as { ok: boolean; sessionToken: string };
    expect(loginJson.ok).toBe(true);
    expect(loginJson.sessionToken).toContain('.');
    const sessionCookie = goodLogin.cookies.get(OPERATOR_SESSION_COOKIE)?.value;
    expect(sessionCookie).toBe(loginJson.sessionToken);

    const sessionCheck = await getSession(
      new NextRequest('http://localhost/api/auth/session', {
        headers: { Authorization: `Bearer ${loginJson.sessionToken}` },
      })
    );
    expect((await sessionCheck.json()).authenticated).toBe(true);

    // 4. Cross-origin cookie mutation is blocked with 403 CSRF
    const csrfBlocked = await postSettings(
      new NextRequest('http://localhost/api/settings', {
        method: 'POST',
        headers: {
          Host: 'nizar.example.com',
          Origin: 'https://evil.example',
          Cookie: `${OPERATOR_SESSION_COOKIE}=${sessionCookie}`,
        },
        body: JSON.stringify({ maxLeveragePolicy: 5 }),
      })
    );
    expect(csrfBlocked.status).toBe(403);

    // 5. Same-origin cookie or Bearer token notifies Railway control on settings & ML rollback
    const engineCalls: Array<{ url: string; action?: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://engine.railway.test/control') {
        const parsed = JSON.parse(String(init?.body || '{}')) as { action?: string };
        engineCalls.push({ url, action: parsed.action });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    mockSupabase.getSupabaseServiceClient.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'engine_settings') {
          return { upsert: vi.fn(async () => ({ error: null })) };
        }
        if (table === 'ml_models') {
          return {
            update: vi.fn(() => {
              const chain = {
                eq: vi.fn(() => chain),
                neq: vi.fn(async () => ({ error: null })),
                then: (resolve: (v: unknown) => void) => resolve({ error: null }),
              };
              return chain;
            }),
          };
        }
        return { select: vi.fn(async () => ({ data: [], error: null })) };
      }),
    });

    const authedSettings = await postSettings(
      new NextRequest('http://localhost/api/settings', {
        method: 'POST',
        headers: {
          Host: 'nizar.example.com',
          Origin: 'http://nizar.example.com',
          Cookie: `${OPERATOR_SESSION_COOKIE}=${sessionCookie}`,
        },
        body: JSON.stringify({ exchange: 'mexc', maxLeveragePolicy: 8 }),
      })
    );
    expect(authedSettings.status).toBe(200);
    expect((await authedSettings.json()).engineReloaded).toBe(true);

    const authedRollback = await postMl(
      new NextRequest('http://localhost/api/ml', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${loginJson.sessionToken}`,
        },
        body: JSON.stringify({ exchange: 'mexc', action: 'ROLLBACK', targetVersion: 'mexc-gbdt-v1' }),
      })
    );
    expect(authedRollback.status).toBe(200);
    expect((await authedRollback.json()).engineReloaded).toBe(true);
    expect(engineCalls.map((c) => c.action)).toEqual(['RELOAD_SETTINGS', 'RELOAD_MODEL']);

    // 6. Logout clears cookie
    const logoutResp = await deleteSession(new NextRequest('http://localhost/api/auth/session', { method: 'DELETE' }));
    expect(logoutResp.status).toBe(200);
    expect(logoutResp.cookies.get(OPERATOR_SESSION_COOKIE)?.value).toBe('');

    // 7. First-run operator claim hashes passcode with scrypt when env key is absent
    delete process.env.DASHBOARD_ACCESS_KEY;
    delete process.env.ENGINE_API_KEY;
    mockSupabase.getSupabaseServiceClient.mockReturnValue(null);
    const claimRes = await claimInitialOperatorPasscode('FirstRunPasscode99!');
    expect(claimRes.ok).toBe(true);
    expect(await verifyOperatorPasscode('FirstRunPasscode99!')).toBe(true);
    expect(await verifyOperatorPasscode('WrongPasscode')).toBe(false);
  });

  it('Paginates historical klines >1500 bars, keeps Platt monotonic, stabilizes PSI against outliers, caps paper leverage margin, and preserves active ML champion in /api/dashboard', async () => {
    // 1. Paginated historical klines beyond 1500 bars
    const mockHistClient = {
      exchangeId: 'binance' as const,
      getKlines: vi.fn(async (_sym: string, interval: string, limit = 200, _st?: number, endTime?: number) => {
        const step = interval === '1m' ? 60_000 : interval === '5m' ? 300_000 : 900_000;
        const anchorEnd = endTime ?? 1_700_200_000_000;
        const count = limit;
        const start = anchorEnd - count * step;
        return Array.from({ length: count }, (_, idx) => ({
          openTime: start + idx * step,
          closeTime: start + (idx + 1) * step - 1,
          open: 100,
          high: 101,
          low: 99,
          close: 100.5,
          volume: 100,
          quoteVolume: 10050,
          trades: 20,
          takerBuyBaseVolume: 55,
          takerBuyQuoteVolume: 5527,
          isClosed: true,
        }));
      }),
    };
    const hist = await fetchRealHistoricalKlines(mockHistClient, 'BTCUSDT', 3000);
    expect(hist.candles1m.length).toBe(3000);
    expect(hist.candles1m[0].openTime).toBeLessThan(hist.candles1m[2999].openTime);

    // 2. Platt scaler never inverts slope (a >= 0.05) on noisy small slices
    const noisyPlatt = fitPlattScaler([2.0, 1.5, 0.5, -0.5, -1.5, -2.0], [0, 0, 0, 1, 1, 1]);
    expect(noisyPlatt.a).toBeGreaterThanOrEqual(0.05);

    // 3. Quantile PSI does not blow up >2.0 from a single outlier in stationary distributions
    const baseDist = Array.from({ length: 100 }, (_, i) => ((i % 20) - 10) * 0.0002);
    baseDist[5] = 0.05; // single extreme candle return
    const recentDist = Array.from({ length: 40 }, (_, i) => ((i % 20) - 10) * 0.0002);
    expect(computePSI(baseDist, recentDist)).toBeLessThan(0.5);

    // 4. Low leverage (2x) on paper account caps notional cleanly instead of failing margin check
    const paper = new AutonomousPaperTradingManager('binance', 1000);
    const spec = buildSpec('BTCUSDT');
    const tightStopSignal = buildSignal('BTCUSDT', 'LONG', 100);
    tightStopSignal.stopPrice = 99.85; // 0.15% tight stop -> unconstrained notional ~2000 > 1000*0.9 at 2x leverage
    const lowLevSettings = resolveCanonicalSettings({ maxLeveragePolicy: 2, maxRiskPerTradePct: 0.5 });
    const openedLowLev = await paper.evaluateSignalEntry({
      signal: tightStopSignal,
      spec,
      book: buildBook('BTCUSDT', 100),
      settings: lowLevSettings,
    });
    expect(openedLowLev).not.toBeNull();
    expect(openedLowLev!.initialMargin).toBeLessThanOrEqual(900);

    // 5. /api/dashboard merges active is_active champion even when omitted from recent 8 rows
    process.env.DASHBOARD_ACCESS_KEY = 'MasterOperatorPass2026!';
    const loginResp = await postSession(
      new NextRequest('http://localhost/api/auth/session', {
        method: 'POST',
        body: JSON.stringify({ action: 'LOGIN', passcode: 'MasterOperatorPass2026!' }),
      })
    );
    const { sessionToken } = (await loginResp.json()) as { sessionToken: string };

    mockSupabase.getSupabaseServiceClient.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'ml_models') {
          let filteredActive = false;
          const chain = {
            select: vi.fn(() => chain),
            eq: vi.fn((col: string, val: unknown) => {
              if (col === 'is_active' && val === true) filteredActive = true;
              return chain;
            }),
            order: vi.fn(() => chain),
            limit: vi.fn(() => {
              if (filteredActive) return chain;
              return Promise.resolve({
                data: [
                  { version: 'rejected-newest', is_active: false, roc_auc: 0.39, brier_score: 0.28 },
                ],
                error: null,
              });
            }),
            maybeSingle: vi.fn(async () => ({
              data: { version: 'champ-older', is_active: true, roc_auc: 0.64, brier_score: 0.21 },
              error: null,
            })),
          };
          return chain;
        }
        const emptyChain = {
          select: vi.fn(() => emptyChain),
          eq: vi.fn(() => emptyChain),
          order: vi.fn(() => emptyChain),
          limit: vi.fn(() => emptyChain),
          maybeSingle: vi.fn(async () => ({ data: null, error: null })),
          then: (res: (v: unknown) => void) => res({ data: [], error: null }),
        };
        return emptyChain;
      }),
    });
    mockExchangeResolver.resolveServerExchangeClient.mockResolvedValue({
      client: {
        hasCredentials: () => false,
        getExchangeInfo: async () => new Map(),
        getTicker24hr: async () => [],
        getPremiumIndex: async () => [],
        getCapabilities: () => ({ executionSupported: true }),
      },
      source: 'public_only',
      maskedKey: null,
    });

    const dashResp = await getDashboard(
      new NextRequest('http://localhost/api/dashboard?exchange=binance', {
        headers: { Authorization: `Bearer ${sessionToken}` },
      })
    );
    expect(dashResp.status).toBe(200);
    const dashJson = (await dashResp.json()) as { mlModels: Array<{ version: string; is_active: boolean }> };
    expect(dashJson.mlModels.some((m) => m.version === 'champ-older' && m.is_active)).toBe(true);
  });
});
