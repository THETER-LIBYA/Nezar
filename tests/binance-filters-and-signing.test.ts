import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  estimateIsolatedLiquidationPrice,
  floorToStep,
  formatByStep,
  getBracketForNotional,
  roundToTick,
  validateOrderFilters,
} from '@/engine/binance/filters';
import { SynchronizedOrderBook } from '@/engine/binance/orderbook';
import { BinanceApiError, BinanceFuturesRestClient } from '@/engine/binance/rest-client';
import type { ContractSpec } from '@/engine/types';
import { decryptSecret, encryptSecret, maskApiKey, redactSecrets } from '@/lib/crypto/secrets';

const SAMPLE_SPEC: ContractSpec = {
  symbol: '1000PEPEUSDT',
  baseAsset: '1000PEPE',
  quoteAsset: 'USDT',
  contractType: 'PERPETUAL',
  status: 'TRADING',
  pricePrecision: 7,
  quantityPrecision: 0,
  tickSize: 0.0000001,
  tickSizeStr: '0.0000001',
  stepSize: 1,
  stepSizeStr: '1',
  minQty: 100,
  maxQty: 10000000,
  marketStepSize: 1,
  marketMinQty: 100,
  minNotional: 5,
  makerCommissionRate: 0.0002,
  takerCommissionRate: 0.0005,
  leverageBrackets: [
    { bracket: 1, initialLeverage: 50, notionalCap: 10000, notionalFloor: 0, maintMarginRatio: 0.01, cum: 0 },
    { bracket: 2, initialLeverage: 20, notionalCap: 50000, notionalFloor: 10000, maintMarginRatio: 0.025, cum: 150 },
  ],
  maxLeverage: 50,
  fundingRate: 0.0001,
  nextFundingTime: 0,
  updatedAt: Date.now(),
};

describe('Binance Signing, Contract Filters, REST Client, OrderBook Sync & Security', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('produces exact HMAC-SHA256 signature matching Binance official specification', () => {
    const secret = '2b5eb11e18796d12d88f13dc27dbbd02c2cc51ff7059765ed9821957d82bb4d9';
    const client = new BinanceFuturesRestClient({
      apiKey: 'dbefbc809e3e83c283a984c3a1459732ea7db1360ca80c5c2c8867408d28cc83',
      apiSecret: secret,
    });
    const qs =
      'symbol=BTCUSDT&side=BUY&type=LIMIT&timeInForce=GTC&quantity=1&price=9000&recvWindow=5000&timestamp=1591702613943';
    const expectedHmac = crypto.createHmac('sha256', secret).update(qs).digest('hex');
    expect(client.signQueryString(qs)).toBe(expectedHmac);
  });

  it('rounds prices, floors quantities, and formats fixed decimals without scientific notation', () => {
    expect(roundToTick(0.012345678, '0.0000001', 'nearest')).toBe(0.0123457);
    expect(roundToTick(0.012345678, '0.0000001', 'floor')).toBe(0.0123456);
    expect(floorToStep(1234.99, '1')).toBe(1234);
    expect(floorToStep(0.1299, '0.01')).toBe(0.12);
    expect(formatByStep(roundToTick(0.00001239, '0.0000001', 'floor'), '0.0000001')).toBe('0.0000123');
    expect(formatByStep(floorToStep(1234.9, '1'), '1')).toBe('1234');
  });

  it('validates minQty, maxQty, minNotional filters, leverage brackets, and LONG/SHORT liquidation estimates', () => {
    const failNotional = validateOrderFilters(SAMPLE_SPEC, 200, 0.01, true);
    expect(failNotional.valid).toBe(false);
    expect(failNotional.reason).toContain('minNotional');

    const failMax = validateOrderFilters(SAMPLE_SPEC, 20_000_000, 0.01, true);
    expect(failMax.valid).toBe(false);
    expect(failMax.reason).toContain('maxQty');

    const pass = validateOrderFilters(SAMPLE_SPEC, 1000, 0.01, true);
    expect(pass.valid).toBe(true);
    expect(pass.adjustedQty).toBe(1000);

    expect(getBracketForNotional(SAMPLE_SPEC.leverageBrackets, 5000).initialLeverage).toBe(50);
    expect(getBracketForNotional(SAMPLE_SPEC.leverageBrackets, 25000).initialLeverage).toBe(20);

    expect(estimateIsolatedLiquidationPrice('LONG', 100, 20, 0.005)).toBeCloseTo(95.5, 2);
    expect(estimateIsolatedLiquidationPrice('SHORT', 100, 20, 0.005)).toBeCloseTo(104.5, 2);
  });

  it('auto-resyncs clock on -1021 drift error and enforces 429 rate-limit cooldown', async () => {
    let signedAttempts = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/fapi/v1/time')) {
        return new Response(JSON.stringify({ serverTime: Date.now() + 250 }), {
          status: 200,
          headers: { 'x-mbx-used-weight-1m': '10' },
        });
      }
      if (url.includes('/fapi/v2/account')) {
        signedAttempts++;
        if (signedAttempts === 1) {
          return new Response(JSON.stringify({ code: -1021, msg: 'Timestamp for this request is outside of the recvWindow.' }), {
            status: 400,
          });
        }
        return new Response(
          JSON.stringify({
            canTrade: true,
            canWithdraw: false,
            feeTier: 0,
            totalWalletBalance: '250.5',
            availableBalance: '200.0',
            totalUnrealizedProfit: '0',
            totalMarginBalance: '250.5',
            totalMaintMargin: '0',
            totalInitialMargin: '0',
          }),
          { status: 200, headers: { 'x-mbx-used-weight-1m': '25' } }
        );
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const client = new BinanceFuturesRestClient({ apiKey: 'testKey123456', apiSecret: 'testSecret123456' });
    const snap = await client.getAccountSnapshot();
    expect(signedAttempts).toBe(2);
    expect(snap.totalWalletBalance).toBe(250.5);
    expect(client.getRateLimitState().usedWeight1m).toBe(25);

    // Trigger 429 rate limit ban
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify({ code: -1003, msg: 'Too many requests' }), {
        status: 429,
        headers: { 'retry-after': '30' },
      });
    }) as typeof fetch;

    await expect(client.getKlines('BTCUSDT', '1m', 10)).rejects.toBeInstanceOf(BinanceApiError);
    await expect(client.getKlines('BTCUSDT', '1m', 10)).rejects.toThrow(/cooldown/i);
  });

  it('verifies API restrictions including withdrawal flag and server egress IP detection', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/fapi/v1/time')) {
        return new Response(JSON.stringify({ serverTime: Date.now() }), { status: 200 });
      }
      if (url.includes('/fapi/v2/account')) {
        return new Response(
          JSON.stringify({
            canTrade: true,
            canWithdraw: false,
            feeTier: 0,
            totalWalletBalance: '100',
            availableBalance: '100',
            totalUnrealizedProfit: '0',
            totalMarginBalance: '100',
            totalMaintMargin: '0',
            totalInitialMargin: '0',
          }),
          { status: 200 }
        );
      }
      if (url.includes('/sapi/v1/account/apiRestrictions')) {
        return new Response(
          JSON.stringify({
            ipRestrict: true,
            enableWithdrawals: true,
            enableFutures: true,
          }),
          { status: 200 }
        );
      }
      if (url.includes('api.ipify.org')) {
        return new Response(JSON.stringify({ ip: '34.120.55.10' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const client = new BinanceFuturesRestClient({ apiKey: 'testKey123456', apiSecret: 'testSecret123456' });
    const check = await client.verifyCredentialsAndPermissions();
    expect(check.valid).toBe(true);
    expect(check.canWithdraw).toBe(true);
    expect(check.ipRestricted).toBe(true);
    expect(check.serverEgressIp).toBe('34.120.55.10');
  });

  it('synchronizes Binance Futures diff depth stream using U/u/pu continuity and detects gaps', () => {
    const client = new BinanceFuturesRestClient();
    const ob = new SynchronizedOrderBook('BTCUSDT', client);

    const ok = ob.applySnapshotAndBufferedEvents(
      100,
      [{ price: 50000, qty: 2 }],
      [{ price: 50001, qty: 2 }],
      [
        {
          symbol: 'BTCUSDT',
          eventTime: 1,
          transactionTime: 1,
          firstUpdateId: 99,
          finalUpdateId: 102,
          prevFinalUpdateId: 98,
          bids: [['50000', '3']],
          asks: [['50001', '1.5']],
        },
        {
          symbol: 'BTCUSDT',
          eventTime: 2,
          transactionTime: 2,
          firstUpdateId: 103,
          finalUpdateId: 105,
          prevFinalUpdateId: 102,
          bids: [['50000.5', '1']],
          asks: [],
        },
      ]
    );

    expect(ok).toBe(true);
    expect(ob.isSynced()).toBe(true);
    const snap = ob.getSnapshot();
    expect(snap.bestBid).toBe(50000.5);
    expect(snap.bestAsk).toBe(50001);

    // Continuity break (pu !== 105) must mark book unsynced immediately
    ob.handleDepthEvent({
      symbol: 'BTCUSDT',
      eventTime: 3,
      transactionTime: 3,
      firstUpdateId: 110,
      finalUpdateId: 112,
      prevFinalUpdateId: 109,
      bids: [['50000', '0']],
      asks: [],
    });
    expect(ob.isSynced()).toBe(false);
  });

  it('encrypts/decrypts secrets with AES-256-GCM, rejects tampered ciphertext, masks keys, and redacts logs', () => {
    process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const cipher = encryptSecret('my-real-binance-secret');
    expect(cipher).not.toContain('my-real-binance-secret');
    expect(decryptSecret(cipher)).toBe('my-real-binance-secret');

    const parts = cipher.split(':');
    const tampered = `${parts[0]}:${parts[1]}:ff${parts[2].slice(2)}`;
    expect(() => decryptSecret(tampered)).toThrow();

    expect(maskApiKey('AbCdEfGhIjKlMnOpQrSt')).toBe('AbCd****QrSt');

    const safe = redactSecrets({
      apiSecret: 'secret123',
      url: 'https://fapi.binance.com/fapi/v2/account?timestamp=1&signature=abcdef1234567890abcdef',
    }) as { apiSecret: string; url: string };
    expect(safe.apiSecret).toBe('[REDACTED]');
    expect(safe.url).toContain('signature=[REDACTED]');
  });
});
