import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mockResolver = vi.hoisted(() => ({
  resolveServerBinanceClient: vi.fn(),
}));

const mockSupabase = vi.hoisted(() => ({
  getSupabaseServiceClient: vi.fn(() => null),
  isSupabaseServerConfigured: vi.fn(() => false),
}));

vi.mock('@/lib/server/binance-resolver', () => mockResolver);
vi.mock('@/lib/supabase/server', () => mockSupabase);

import { GET as getHealth } from '@/app/api/health/route';
import { POST as verifyBinance } from '@/app/api/binance/verify/route';
import { POST as controlEngine } from '@/app/api/engine/control/route';
import { POST as saveSettings } from '@/app/api/settings/route';
import { POST as pushAction } from '@/app/api/push/route';
import { POST as mlAction } from '@/app/api/ml/route';

describe('Next.js App Router API Route Security & Validation', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.clearAllMocks();
    mockSupabase.getSupabaseServiceClient.mockReturnValue(null);
  });

  it('GET /api/health returns connectivity and config booleans without leaking secrets', async () => {
    mockResolver.resolveServerBinanceClient.mockResolvedValue({
      client: {
        hasCredentials: () => false,
        syncServerTime: vi.fn(async () => 12),
      },
      source: 'public_only',
    });

    const resp = await getHealth();
    expect(resp.status).toBe(200);
    const body = await resp.json();
    expect(body.ok).toBe(true);
    expect(body.connectivity.binancePublicReachable).toBe(true);
    expect(body.config.binanceCredentialsSource).toBe('public_only');
    expect(JSON.stringify(body)).not.toContain('apiSecret');
  });

  it('POST /api/binance/verify rejects malformed input (400), rejects withdrawal-enabled keys (403), and returns IP metadata on valid keys (200)', async () => {
    const badReq = new NextRequest('http://localhost/api/binance/verify', {
      method: 'POST',
      body: JSON.stringify({ apiKey: 'short', apiSecret: 'bad' }),
    });
    const badResp = await verifyBinance(badReq);
    expect(badResp.status).toBe(400);

    // Mock fetch for Binance verification inside verify route
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/fapi/v1/time')) {
        return new Response(JSON.stringify({ serverTime: Date.now() }), { status: 200 });
      }
      if (url.includes('/fapi/v2/account')) {
        return new Response(
          JSON.stringify({
            canTrade: true,
            canWithdraw: true, // unsafe!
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
        return new Response(JSON.stringify({ ipRestrict: false, enableWithdrawals: true, enableFutures: true }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ ip: '1.2.3.4' }), { status: 200 });
    }) as typeof fetch;

    const withdrawReq = new NextRequest('http://localhost/api/binance/verify', {
      method: 'POST',
      body: JSON.stringify({
        apiKey: 'ValidLengthBinanceKey12345',
        apiSecret: 'ValidLengthBinanceSecret12345',
        saveEncrypted: false,
      }),
    });
    const withdrawResp = await verifyBinance(withdrawReq);
    expect(withdrawResp.status).toBe(403);

    // Valid Futures-only key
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
            totalWalletBalance: '500.25',
            availableBalance: '450.00',
            totalUnrealizedProfit: '0',
            totalMarginBalance: '500.25',
            totalMaintMargin: '0',
            totalInitialMargin: '0',
          }),
          { status: 200 }
        );
      }
      if (url.includes('/sapi/v1/account/apiRestrictions')) {
        return new Response(JSON.stringify({ ipRestrict: true, enableWithdrawals: false, enableFutures: true }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ ip: '35.190.10.2' }), { status: 200 });
    }) as typeof fetch;

    const validReq = new NextRequest('http://localhost/api/binance/verify', {
      method: 'POST',
      body: JSON.stringify({
        apiKey: 'AbCdEfGhIjKlMnOpQrStUvWxYz',
        apiSecret: 'SecretKeyValue1234567890ABCD',
        saveEncrypted: false,
      }),
    });
    const validResp = await verifyBinance(validReq);
    expect(validResp.status).toBe(200);
    const validBody = await validResp.json();
    expect(validBody.ok).toBe(true);
    expect(validBody.maskedKey).toBe('AbCd****WxYz');
    expect(validBody.verification.ipRestricted).toBe(true);
    expect(validBody.verification.serverEgressIp).toBe('35.190.10.2');

    // Test saveEncrypted=true -> encrypts with AES-256-GCM, stores in exchange_connections, and notifies ENGINE_URL
    process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    process.env.ENGINE_URL = 'https://engine.railway.test';
    process.env.ENGINE_API_KEY = 'rail-secret-token';

    const storedRows: Array<Record<string, unknown>> = [];
    let engineReloadCalled = false;
    mockSupabase.getSupabaseServiceClient.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'accounts') {
          return {
            upsert: vi.fn(() => ({
              select: vi.fn(() => ({
                single: vi.fn(async () => ({ data: { id: 'acct-uuid-1' }, error: null })),
              })),
            })),
          };
        }
        return {
          update: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })),
          insert: vi.fn(async (row: Record<string, unknown>) => {
            storedRows.push(row);
            return { error: null };
          }),
        };
      }),
    } as never);

    const prevFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://engine.railway.test/control') {
        engineReloadCalled =
          init?.method === 'POST' &&
          JSON.stringify(init.headers).includes('Bearer rail-secret-token') &&
          String(init.body).includes('RELOAD_CREDENTIALS');
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return prevFetch(input, init);
    }) as typeof fetch;

    const saveResp = await verifyBinance(
      new NextRequest('http://localhost/api/binance/verify', {
        method: 'POST',
        body: JSON.stringify({
          apiKey: 'AbCdEfGhIjKlMnOpQrStUvWxYz',
          apiSecret: 'SecretKeyValue1234567890ABCD',
          saveEncrypted: true,
        }),
      })
    );
    expect(saveResp.status).toBe(200);
    const saveBody = await saveResp.json();
    expect(saveBody.savedToSupabase).toBe(true);
    expect(saveBody.engineReloaded).toBe(true);
    expect(engineReloadCalled).toBe(true);
    expect(storedRows[0]?.api_key_masked).toBe('AbCd****WxYz');
    expect(String(storedRows[0]?.api_key_encrypted)).not.toContain('AbCdEfGhIjKlMnOpQrStUvWxYz');
    expect(String(storedRows[0]?.api_secret_encrypted)).not.toContain('SecretKeyValue1234567890ABCD');

    delete process.env.ENGINE_URL;
    delete process.env.ENGINE_API_KEY;
  });

  it('POST /api/engine/control gates START_TRADING on valid credentials & executes STOP_TRADING cleanly', async () => {
    mockResolver.resolveServerBinanceClient.mockResolvedValue({
      client: { hasCredentials: () => false },
      source: 'public_only',
    });

    const startBlocked = await controlEngine(
      new NextRequest('http://localhost/api/engine/control', {
        method: 'POST',
        body: JSON.stringify({ action: 'START_TRADING' }),
      })
    );
    expect(startBlocked.status).toBe(400);

    const stopAllowed = await controlEngine(
      new NextRequest('http://localhost/api/engine/control', {
        method: 'POST',
        body: JSON.stringify({ action: 'STOP_TRADING' }),
      })
    );
    expect(stopAllowed.status).toBe(200);
    const stopBody = await stopAllowed.json();
    expect(stopBody.ok).toBe(true);
    expect(stopBody.tradingEnabled).toBe(false);
  });

  it('POST /api/settings validates risk bounds strictly and fails closed (503) without Supabase', async () => {
    const outOfBounds = await saveSettings(
      new NextRequest('http://localhost/api/settings', {
        method: 'POST',
        body: JSON.stringify({ maxRiskPerTradePct: 50 }), // > max 5%
      })
    );
    expect(outOfBounds.status).toBe(400);

    const validNoDb = await saveSettings(
      new NextRequest('http://localhost/api/settings', {
        method: 'POST',
        body: JSON.stringify({ maxRiskPerTradePct: 1.0, maxLeveragePolicy: 15 }),
      })
    );
    expect(validNoDb.status).toBe(503);
  });

  it('POST /api/push and POST /api/ml validate inputs and insufficient samples cleanly', async () => {
    const badPush = await pushAction(
      new NextRequest('http://localhost/api/push', {
        method: 'POST',
        body: JSON.stringify({ action: 'INVALID' }),
      })
    );
    expect(badPush.status).toBe(400);

    mockResolver.resolveServerBinanceClient.mockResolvedValue({
      client: {
        getKlines: vi.fn(async () => []),
      },
      source: 'public_only',
    });

    const insufficientMl = await mlAction(
      new NextRequest('http://localhost/api/ml', {
        method: 'POST',
        body: JSON.stringify({ action: 'TRAIN_WALK_FORWARD', symbols: ['BTCUSDT'] }),
      })
    );
    expect(insufficientMl.status).toBe(400);
  });
});
