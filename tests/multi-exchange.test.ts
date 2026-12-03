import crypto from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateOrderFilters } from '@/engine/binance/filters';
import { parseMexcContractSpec, normalizeMexcSymbol, toMexcKlineInterval } from '@/engine/mexc/filters';
import { MexcFuturesRestClient } from '@/engine/mexc/rest-client';
import { SerializedTrainingCoordinator } from '@/engine/ml/scheduler';
import { AutonomousPaperTradingManager } from '@/engine/paper/paper-trader';
import { evaluateRiskAndCosts } from '@/engine/risk/risk-engine';
import { UniverseScanner } from '@/engine/scanner/universe-scanner';
import { MultiExchangeEngineSupervisor } from '@/engine/supervisor';
import { CANONICAL_ENGINE_SETTINGS } from '@/engine/config/defaults';
import type { ContractSpec, OrderBookSnapshot, SignalCandidate } from '@/engine/types';

const mockSupabase = vi.hoisted(() => ({
  getSupabaseServiceClient: vi.fn(() => null),
  isSupabaseServerConfigured: vi.fn(() => false),
}));

vi.mock('@/lib/supabase/server', () => mockSupabase);

import { GET as getDashboard } from '@/app/api/dashboard/route';
import { POST as controlEngine } from '@/app/api/engine/control/route';
import { POST as verifyExchange } from '@/app/api/exchanges/verify/route';
import { POST as saveSettings } from '@/app/api/settings/route';

function makeMexcBtcSpec(): ContractSpec {
  return parseMexcContractSpec({
    symbol: 'BTC_USDT',
    baseCoin: 'BTC',
    quoteCoin: 'USDT',
    contractSize: 0.0001,
    minVol: 1,
    maxVol: 1_000_000,
    volScale: 0,
    priceScale: 1,
    volUnit: 1,
    priceUnit: 0.1,
    maxLeverage: 125,
    makerFeeRate: 0,
    takerFeeRate: 0.0002,
    maintenanceMarginRate: 0.004,
    state: 0,
  });
}

function makeBook(symbol: string, bid: number, ask: number): OrderBookSnapshot {
  const mid = (bid + ask) / 2;
  return {
    symbol,
    bids: [
      { price: bid, qty: 50000 },
      { price: bid - 1, qty: 50000 },
    ],
    asks: [
      { price: ask, qty: 50000 },
      { price: ask + 1, qty: 50000 },
    ],
    bestBid: bid,
    bestAsk: ask,
    midPrice: mid,
    spreadBps: ((ask - bid) / mid) * 10000,
    lastUpdateId: 100,
    synced: true,
    updatedAt: Date.now(),
  };
}

function makeSignal(symbol: string, _exchangeId: 'binance' | 'mexc', entry: number): SignalCandidate {
  const atr = entry * 0.002;
  const book = makeBook(symbol, entry - 2, entry + 2);
  return {
    id: `sig-${_exchangeId}-1`,
    symbol,
    strategy: 'MOMENTUM_HARVEST',
    direction: 'LONG',
    entryPrice: entry,
    stopPrice: entry * 0.996,
    tp1Price: entry * 1.005,
    tp2Price: entry * 1.012,
    candleCloseTime: Date.now(),
    atr1m: atr,
    marketRegime: 'TRENDING_UP',
    features: {
      return1m: 0.002,
      return5m: 0.004,
      return15m: 0.008,
      bodyRatio1m: 0.72,
      upperWickAtrRatio: 0.15,
      lowerWickAtrRatio: 0.25,
      atrPct1m: 0.2,
      volatilityRatio: 1.2,
      relativeVolume1m: 1.8,
      volumeDeltaRatio: 0.35,
      orderbookImbalanceL5: 0.25,
      orderbookImbalanceL20: 0.2,
      spreadBps: book.spreadBps,
      nearestLiquidityDistAtr: 0.8,
      sweepDetected: 1,
      reclaimConfirmed: 1,
      trend15mScore: 0.65,
      trend1hScore: 0.55,
      momentumVelocity: 1.1,
      vwapDistanceAtr: 0.5,
      fundingRateBps: 1.0,
      openInterestChangePct: 0.4,
      marketRegimeCode: 1,
      estimatedCostBps: 6.5,
    },
    rawScore: 0.78,
    mlProbability: 0.72,
    calibratedProbability: 0.72,
    modelVersion: 'gbdt_v1',
    liquidityContext: {
      vwap: entry * 0.998,
      pdh: entry * 1.015,
      pdl: entry * 0.985,
      asianHigh: null,
      asianLow: null,
    },
    orderflow: {
      symbol,
      windowMs: 60_000,
      aggressiveBuyVolume: 120_000,
      aggressiveSellVolume: 60_000,
      volumeDelta: 60_000,
      tradeImbalance: 0.33,
      spreadBps: book.spreadBps,
      orderbookImbalanceL5: 0.25,
      orderbookImbalanceL20: 0.2,
      bidDepthNotional: 250_000,
      askDepthNotional: 180_000,
      depthChangeRatio: 0.1,
      bidWalls: [],
      askWalls: [],
      suddenLiquidityRemoval: false,
      largeTradesCount: 4,
      absorptionScore: 0.6,
      marketImpactBpsPer10k: 1.2,
      priceResponseRatio: 0.8,
      capturedAt: Date.now(),
      dataSource: 'LIVE_L2_AGGTRADE',
    },
    rationale: ['Momentum breakout'],
  };
}

describe('Multi-Exchange Architecture (Binance USD-M + MEXC Futures)', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.clearAllMocks();
    mockSupabase.getSupabaseServiceClient.mockReturnValue(null);
    delete process.env.MEXC_API_KEY;
    delete process.env.MEXC_API_SECRET;
  });

  it('MEXC filters & signing normalize symbols, parse contractSize, and compute official lowercase HMAC-SHA256', () => {
    expect(normalizeMexcSymbol('btcusdt')).toBe('BTC_USDT');
    expect(normalizeMexcSymbol('SOL_USDT')).toBe('SOL_USDT');
    expect(toMexcKlineInterval('15m')).toBe('Min15');

    const spec = makeMexcBtcSpec();
    expect(spec.exchangeId).toBe('mexc');
    expect(spec.contractSize).toBe(0.0001);
    expect(spec.stepSize).toBe(1);
    expect(spec.tickSize).toBe(0.1);

    const client = new MexcFuturesRestClient({
      apiKey: 'mx0TestApiKey123',
      apiSecret: 'mxSecretKey456',
    });
    const reqTime = '1700000000000';
    const paramString = 'page_num=1&page_size=5';
    const expected = crypto
      .createHmac('sha256', 'mxSecretKey456')
      .update(`mx0TestApiKey123${reqTime}${paramString}`)
      .digest('hex')
      .toLowerCase();

    expect(client.signFuturesRequest(reqTime, paramString)).toBe(expected);
  });

  it('MEXC credential verification rejects WITHDRAW permissions and probes OpenAPI maintenance capabilities cleanly', async () => {
    const client = new MexcFuturesRestClient({
      apiKey: 'mx0ValidKey123456',
      apiSecret: 'mxValidSecret123456',
    });

    // Case 1: Spot V3 permissions include WITHDRAW -> security reject
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/v1/contract/ping')) {
        return new Response(JSON.stringify({ success: true, code: 0, data: Date.now() }), { status: 200 });
      }
      if (url.includes('/api/v1/private/account/assets')) {
        return new Response(
          JSON.stringify({
            success: true,
            code: 0,
            data: [{ currency: 'USDT', availableBalance: 250, equity: 260, frozenBalance: 0, positionMargin: 10 }],
          }),
          { status: 200 }
        );
      }
      if (url.includes('/api/v3/account')) {
        return new Response(
          JSON.stringify({ canTrade: true, permissions: ['SPOT', 'WITHDRAW'] }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ip: '1.2.3.4' }), { status: 200 });
    }) as typeof fetch;

    const withdrawResult = await client.verifyCredentialsAndPermissions();
    expect(withdrawResult.canWithdraw).toBe(true);
    expect(withdrawResult.canTrade).toBe(false);
    expect(withdrawResult.failedPermission).toBe('enableWithdrawals');

    // Case 2: Withdrawals disabled, account read succeeds, but OpenAPI order endpoint reports maintenance (code 510)
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/v1/contract/ping')) {
        return new Response(JSON.stringify({ success: true, code: 0, data: Date.now() }), { status: 200 });
      }
      if (url.includes('/api/v1/private/account/assets')) {
        return new Response(
          JSON.stringify({
            success: true,
            code: 0,
            data: [{ currency: 'USDT', availableBalance: 500, equity: 500, frozenBalance: 0, positionMargin: 0 }],
          }),
          { status: 200 }
        );
      }
      if (url.includes('/api/v3/account')) {
        return new Response(JSON.stringify({ canTrade: false, permissions: ['SPOT', 'FUTURES'] }), { status: 200 });
      }
      if (url.includes('/api/v1/private/order/list/open_orders')) {
        return new Response(JSON.stringify({ success: false, code: 510, message: 'OpenAPI under maintenance' }), {
          status: 400,
        });
      }
      if (url.includes('/api/v1/private/position/position_mode')) {
        return new Response(JSON.stringify({ success: true, code: 0, data: 2 }), { status: 200 });
      }
      return new Response(JSON.stringify({ ip: '9.9.9.9' }), { status: 200 });
    }) as typeof fetch;

    const probeResult = await client.verifyCredentialsAndPermissions();
    expect(probeResult.valid).toBe(true);
    expect(probeResult.canWithdraw).toBe(false);
    expect(probeResult.canTrade).toBe(false);
    expect(probeResult.capabilities?.accountReadReady).toBe(true);
    expect(probeResult.capabilities?.executionSupported).toBe(false);
    expect(probeResult.capabilities?.positionMode).toBe('ONE_WAY');
    expect(probeResult.totalWalletBalance).toBe(500);
  });

  it('Risk sizing and order filters honor MEXC contractSize multiplier accurately', () => {
    const spec = makeMexcBtcSpec(); // contractSize = 0.0001 BTC per contract => 1 contract at $100,000 = $10 notional
    const filterCheck = validateOrderFilters(spec, 12.6, 100_000, true);
    expect(filterCheck.valid).toBe(true);
    expect(filterCheck.adjustedQty).toBe(12); // floored to integer contracts (volScale 0)

    const signal = makeSignal('BTC_USDT', 'mexc', 100_000);
    const book = makeBook('BTC_USDT', 99_995, 100_005);
    const risk = evaluateRiskAndCosts(signal, spec, book, {
      account: {
        exchangeId: 'mexc',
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
        lastSyncedAt: Date.now(),
      },
      settings: CANONICAL_ENGINE_SETTINGS,
      openPositions: [],
      dailyRealizedPnl: 0,
      consecutiveLosses: 0,
      lastLossAt: 0,
      lastMarketUpdateAt: Date.now(),
      userStreamConnected: true,
      hasActiveOrderForSymbol: false,
    });

    expect(risk.approved).toBe(true);
    // 100,000 * 0.0001 = 10 USDT per contract
    expect(risk.positionNotional).toBe(risk.quantity * 0.0001 * 100_000);
    expect(risk.quantity).toBeGreaterThanOrEqual(10);
  });

  it('SerializedTrainingCoordinator enforces strict mutex concurrency=1 across Binance and MEXC', async () => {
    const coordinator = new SerializedTrainingCoordinator();
    let currentRunning = 0;
    let maxConcurrent = 0;
    const order: string[] = [];

    const runJob = (ex: 'binance' | 'mexc', delayMs: number) =>
      coordinator.runExclusive(ex, async () => {
        currentRunning += 1;
        maxConcurrent = Math.max(maxConcurrent, currentRunning);
        order.push(`${ex}:start`);
        await new Promise((r) => setTimeout(r, delayMs));
        order.push(`${ex}:end`);
        currentRunning -= 1;
        return ex;
      });

    const results = await Promise.all([runJob('binance', 25), runJob('mexc', 15)]);
    expect(results).toEqual(['binance', 'mexc']);
    expect(maxConcurrent).toBe(1);
    expect(order).toEqual(['binance:start', 'binance:end', 'mexc:start', 'mexc:end']);
    expect(coordinator.isBusy()).toBe(false);
  });

  it('AutonomousPaperTradingManager isolates Binance/MEXC books and executes partial TP1 + TP2 with contractSize', async () => {
    const binancePaper = new AutonomousPaperTradingManager('binance', 1000);
    const mexcPaper = new AutonomousPaperTradingManager('mexc', 1000);

    const spec = makeMexcBtcSpec(); // 0.0001 per contract
    const entry = 100_000;
    const signal = makeSignal('BTC_USDT', 'mexc', entry);
    const book = makeBook('BTC_USDT', 99_995, 100_000);

    const opened = await mexcPaper.evaluateSignalEntry({
      signal,
      spec,
      book,
      settings: CANONICAL_ENGINE_SETTINGS,
    });

    expect(opened).not.toBeNull();
    expect(opened?.exchangeId).toBe('mexc');
    expect(opened?.contractSize).toBe(0.0001);
    expect(mexcPaper.getOpenPositions()).toHaveLength(1);
    expect(binancePaper.getOpenPositions()).toHaveLength(0);
    expect(binancePaper.getAccountSnapshot().walletBalance).toBe(1000);

    // Hit TP1 -> partial lock + breakeven SL shift
    await mexcPaper.onPriceTick('BTC_USDT', signal.tp1Price + 1, spec);
    const afterTp1 = mexcPaper.getOpenPositions()[0];
    expect(afterTp1.tp1Filled).toBe(true);
    expect(afterTp1.stopLossPrice).toBeGreaterThanOrEqual(afterTp1.entryPrice);

    // Hit TP2 -> closes remainder cleanly with positive netPnL
    const closed = await mexcPaper.onPriceTick('BTC_USDT', signal.tp2Price + 2, spec);
    expect(closed).not.toBeNull();
    expect(closed?.exitReason).toBe('TAKE_PROFIT_2');
    expect(closed?.outcome).toBe('WIN');
    expect(mexcPaper.getOpenPositions()).toHaveLength(0);
    expect(mexcPaper.getAccountSnapshot().walletBalance).toBeGreaterThan(1000);
    expect(mexcPaper.getAccountSnapshot().tradesCount).toBe(1);

    // Drifted ML score (e.g. 0.44) must NOT freeze autonomous paper exploration
    const driftedSignal = { ...makeSignal('ETH_USDT', 'mexc', 2000), calibratedProbability: 0.44 };
    const ethSpec = { ...spec, symbol: 'ETH_USDT', baseAsset: 'ETH', contractSize: 0.01, minNotional: 5 };
    const ethBook = makeBook('ETH_USDT', 1999.5, 2000);
    const explored = await mexcPaper.evaluateSignalEntry({
      signal: driftedSignal,
      spec: ethSpec,
      book: ethBook,
      settings: CANONICAL_ENGINE_SETTINGS,
    });
    expect(explored).not.toBeNull();
    expect(explored?.mlPredictedProb).toBe(0.44);
  });

  it('UniverseScanner deprioritizes unaffordable minNotional contracts for small live accounts', async () => {
    const scanner = new UniverseScanner({
      getTicker24hr: async () => [
        { symbol: 'BTCUSDT', priceChangePercent: -4.5, lastPrice: 60000, quoteVolume: 12_000_000_000 },
        { symbol: 'DOGEUSDT', priceChangePercent: 6.2, lastPrice: 0.14, quoteVolume: 450_000_000 },
      ],
      getPremiumIndex: async () => [
        { symbol: 'BTCUSDT', markPrice: 60000, lastFundingRate: 0.0001, nextFundingTime: 0 },
        { symbol: 'DOGEUSDT', markPrice: 0.14, lastFundingRate: 0.0001, nextFundingTime: 0 },
      ],
    });
    const baseSpec: ContractSpec = {
      symbol: 'BTCUSDT',
      baseAsset: 'BTC',
      quoteAsset: 'USDT',
      contractType: 'PERPETUAL',
      status: 'TRADING',
      pricePrecision: 2,
      quantityPrecision: 3,
      contractSize: 1,
      tickSize: 0.1,
      tickSizeStr: '0.1',
      stepSize: 0.001,
      stepSizeStr: '0.001',
      minQty: 0.001,
      maxQty: 1000,
      marketStepSize: 0.001,
      marketMinQty: 0.001,
      minNotional: 100,
      makerCommissionRate: 0.0002,
      takerCommissionRate: 0.0005,
      leverageBrackets: [],
      maxLeverage: 20,
      fundingRate: 0.0001,
      nextFundingTime: 0,
      updatedAt: 0,
    };
    const specs = new Map<string, ContractSpec>([
      ['BTCUSDT', baseSpec],
      [
        'DOGEUSDT',
        {
          ...baseSpec,
          symbol: 'DOGEUSDT',
          baseAsset: 'DOGE',
          tickSize: 0.00001,
          tickSizeStr: '0.00001',
          stepSize: 1,
          stepSizeStr: '1',
          minQty: 1,
          minNotional: 5,
        },
      ],
    ]);

    const ranked = await scanner.scanUniverse(specs, {
      maxActiveSymbols: 5,
      minQuoteVolume24h: 10_000_000,
      preferLowNominalPrice: true,
      maxAffordableNotional: 22,
    });
    expect(ranked[0].symbol).toBe('DOGEUSDT');
  });

  it('MultiExchangeEngineSupervisor serves independent /health, /state?exchange=..., and /control per exchange', async () => {
    const prevKey = process.env.ENGINE_API_KEY;
    process.env.ENGINE_API_KEY = 'supervisor-test-secret';
    const supervisor = new MultiExchangeEngineSupervisor();
    const server = supervisor.startHttpServer(0);

    try {
      await new Promise<void>((resolve) => {
        if (server.listening) resolve();
        else server.once('listening', () => resolve());
      });
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Expected numeric port');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      // 1. Unauthenticated /health reports both exchanges safely
      const healthResp = await originalFetch(`${baseUrl}/health`);
      expect(healthResp.status).toBe(200);
      const healthJson = (await healthResp.json()) as {
        ok: boolean;
        exchanges: { binance: { exchangeId: string }; mexc: { exchangeId: string } };
      };
      expect(healthJson.ok).toBe(true);
      expect(healthJson.exchanges.binance.exchangeId).toBe('binance');
      expect(healthJson.exchanges.mexc.exchangeId).toBe('mexc');

      // 2. /state requires Bearer token
      const unauthState = await originalFetch(`${baseUrl}/state?exchange=mexc`);
      expect(unauthState.status).toBe(401);

      const mexcStateResp = await originalFetch(`${baseUrl}/state?exchange=mexc`, {
        headers: { Authorization: 'Bearer supervisor-test-secret' },
      });
      expect(mexcStateResp.status).toBe(200);
      const mexcState = (await mexcStateResp.json()) as {
        exchangeId: string;
        exchangesSummary: { binance: { exchangeId: string }; mexc: { exchangeId: string } };
      };
      expect(mexcState.exchangeId).toBe('mexc');
      expect(mexcState.exchangesSummary.binance.exchangeId).toBe('binance');
      expect(mexcState.exchangesSummary.mexc.exchangeId).toBe('mexc');

      // 3. Control command targeting MEXC leaves Binance untouched
      const stopMexc = await originalFetch(`${baseUrl}/control`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer supervisor-test-secret',
        },
        body: JSON.stringify({ exchange: 'mexc', action: 'STOP_TRADING' }),
      });
      expect(stopMexc.status).toBe(200);
      const stopJson = (await stopMexc.json()) as { exchangeId: string; tradingEnabled: boolean };
      expect(stopJson.exchangeId).toBe('mexc');
      expect(stopJson.tradingEnabled).toBe(false);
    } finally {
      await supervisor.shutdown();
      if (prevKey === undefined) delete process.env.ENGINE_API_KEY;
      else process.env.ENGINE_API_KEY = prevKey;
    }
  });

  it('Next.js routes scope /api/exchanges/verify, /api/dashboard, /api/engine/control, and /api/settings cleanly by exchange', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/v1/contract/ping')) {
        return new Response(JSON.stringify({ success: true, code: 0, data: Date.now() }), { status: 200 });
      }
      if (url.includes('/api/v1/private/account/assets')) {
        return new Response(
          JSON.stringify({
            success: true,
            code: 0,
            data: [{ currency: 'USDT', availableBalance: 320, equity: 325, frozenBalance: 0, positionMargin: 5 }],
          }),
          { status: 200 }
        );
      }
      if (url.includes('/api/v3/account')) {
        return new Response(JSON.stringify({ canTrade: false, permissions: ['FUTURES'] }), { status: 200 });
      }
      if (url.includes('/api/v1/private/order/list/open_orders')) {
        return new Response(JSON.stringify({ success: true, code: 0, data: [] }), { status: 200 });
      }
      if (url.includes('/api/v1/private/stoporder/list/orders')) {
        return new Response(JSON.stringify({ success: true, code: 0, data: [] }), { status: 200 });
      }
      if (url.includes('/api/v1/private/position/position_mode')) {
        return new Response(JSON.stringify({ success: true, code: 0, data: 2 }), { status: 200 });
      }
      if (url.includes('contract.mexc.com/api/v1/contract/ticker')) {
        return new Response(JSON.stringify({ success: true, code: 0, data: [] }), { status: 200 });
      }
      if (url.includes('api.ipify.org')) {
        return new Response(JSON.stringify({ ip: '10.20.30.40' }), { status: 200 });
      }
      return new Response(JSON.stringify({ serverTime: Date.now() }), { status: 200 });
    }) as typeof fetch;

    const verifyResp = await verifyExchange(
      new NextRequest('http://localhost/api/exchanges/verify', {
        method: 'POST',
        body: JSON.stringify({
          exchange: 'mexc',
          apiKey: 'mx0TestApiKey123456',
          apiSecret: 'mxTestApiSecret123456',
          saveEncrypted: false,
        }),
      })
    );
    expect(verifyResp.status).toBe(200);
    const verifyJson = await verifyResp.json();
    expect(verifyJson.ok).toBe(true);
    expect(verifyJson.exchange).toBe('mexc');
    expect(verifyJson.verification.capabilities.executionSupported).toBe(true);

    const mexcDashResp = await getDashboard(new NextRequest('http://localhost/api/dashboard?exchange=mexc'));
    expect(mexcDashResp.status).toBe(200);
    const mexcDash = await mexcDashResp.json();
    expect(mexcDash.exchangeId).toBe('mexc');
    expect(mexcDash.paperTrading.account.exchangeId).toBe('mexc');

    const ctrlResp = await controlEngine(
      new NextRequest('http://localhost/api/engine/control', {
        method: 'POST',
        body: JSON.stringify({ exchange: 'mexc', action: 'STOP_TRADING' }),
      })
    );
    expect(ctrlResp.status).toBe(200);
    const ctrlJson = await ctrlResp.json();
    expect(ctrlJson.exchangeId).toBe('mexc');
    expect(ctrlJson.tradingEnabled).toBe(false);

    const settingsResp = await saveSettings(
      new NextRequest('http://localhost/api/settings', {
        method: 'POST',
        body: JSON.stringify({ exchange: 'mexc', maxRiskPerTradePct: 1.0 }),
      })
    );
    expect(settingsResp.status).toBe(503);
  });
});
