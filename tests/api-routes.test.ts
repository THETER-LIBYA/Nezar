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
import { GET as getDashboard } from '@/app/api/dashboard/route';
import { POST as verifyBinance } from '@/app/api/binance/verify/route';
import { POST as controlEngine } from '@/app/api/engine/control/route';
import { POST as saveSettings } from '@/app/api/settings/route';
import { POST as pushAction } from '@/app/api/push/route';
import { POST as mlAction } from '@/app/api/ml/route';
import { NizarQuantEngine } from '@/engine/index';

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

    // Valid Futures-only key even when /fapi/v2/account returns account.canWithdraw: true (account standing),
    // with Enable Reading=true, Enable Futures=true, Enable Withdrawals=false, UniversalTransfer=false, Spot=false, Margin=false
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/fapi/v1/time')) {
        return new Response(JSON.stringify({ serverTime: Date.now() }), { status: 200 });
      }
      if (url.includes('/fapi/v2/account')) {
        return new Response(
          JSON.stringify({
            canTrade: true,
            canWithdraw: true, // Normal Futures account standing — must NOT fail API key withdrawal check!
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
        return new Response(
          JSON.stringify({
            ipRestrict: true,
            enableReading: true,
            enableWithdrawals: false,
            enableFutures: true,
            enableInternalTransfer: false,
            permitsUniversalTransfer: false,
            enableSpotAndMarginTrading: false,
            enableMargin: false,
          }),
          { status: 200 }
        );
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
    expect(validBody.verification.canWithdraw).toBe(false);
    expect(validBody.verification.canTrade).toBe(true);
    expect(validBody.verification.permissions.enableFutures).toBe(true);
    expect(validBody.verification.permissions.enableWithdrawals).toBe(false);
    expect(validBody.verification.permissions.accountCanWithdraw).toBe(true);
    expect(validBody.verification.ipRestricted).toBe(true);
    expect(validBody.verification.serverEgressIp).toBe('35.190.10.2');
    expect(JSON.stringify(validBody)).not.toContain('SecretKeyValue1234567890ABCD');

    // Read-only key (enableFutures=false, enableWithdrawals=false) -> 403 diagnosing enableFutures specifically
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/fapi/v1/time')) return new Response(JSON.stringify({ serverTime: Date.now() }), { status: 200 });
      if (url.includes('/fapi/v2/account')) {
        return new Response(
          JSON.stringify({ canTrade: true, canWithdraw: true, feeTier: 0, totalWalletBalance: '100', availableBalance: '100' }),
          { status: 200 }
        );
      }
      if (url.includes('/sapi/v1/account/apiRestrictions')) {
        return new Response(
          JSON.stringify({ ipRestrict: true, enableReading: true, enableWithdrawals: false, enableFutures: false }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ip: '35.190.10.2' }), { status: 200 });
    }) as typeof fetch;

    const noFuturesResp = await verifyBinance(
      new NextRequest('http://localhost/api/binance/verify', {
        method: 'POST',
        body: JSON.stringify({
          apiKey: 'AbCdEfGhIjKlMnOpQrStUvWxYz',
          apiSecret: 'SecretKeyValue1234567890ABCD',
          saveEncrypted: false,
        }),
      })
    );
    expect(noFuturesResp.status).toBe(403);
    const noFuturesBody = await noFuturesResp.json();
    expect(noFuturesBody.ok).toBe(false);
    expect(noFuturesBody.failedPermission).toBe('enableFutures');
    expect(noFuturesBody.error).toContain('enableFutures');
    expect(JSON.stringify(noFuturesBody)).not.toContain('SecretKeyValue1234567890ABCD');

    // Restore Futures-enabled mock before saveEncrypted test
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/fapi/v1/time')) return new Response(JSON.stringify({ serverTime: Date.now() }), { status: 200 });
      if (url.includes('/fapi/v2/account')) {
        return new Response(
          JSON.stringify({ canTrade: true, canWithdraw: true, feeTier: 0, totalWalletBalance: '500.25', availableBalance: '450.00' }),
          { status: 200 }
        );
      }
      if (url.includes('/sapi/v1/account/apiRestrictions')) {
        return new Response(
          JSON.stringify({ ipRestrict: true, enableReading: true, enableWithdrawals: false, enableFutures: true }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ip: '35.190.10.2' }), { status: 200 });
    }) as typeof fetch;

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

  it('Railway Control HTTP server exempts only GET /health without leaking secrets while enforcing ENGINE_API_KEY on all protected endpoints', async () => {
    const prevKey = process.env.ENGINE_API_KEY;
    process.env.ENGINE_API_KEY = 'railway-test-secret-key';
    const engine = new NizarQuantEngine();
    const server = engine.startControlHttpServer(0);

    try {
      await new Promise<void>((resolve) => {
        if (server.listening) resolve();
        else server.once('listening', () => resolve());
      });
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Expected numeric port');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      // 1. GET /health, GET /health/, and GET /health?probe=1 succeed without Authorization
      for (const path of ['/health', '/health/', '/health?probe=railway']) {
        const resp = await originalFetch(`${baseUrl}${path}`);
        expect(resp.status).toBe(200);
        const json = (await resp.json()) as Record<string, unknown>;
        expect(json.ok).toBe(true);
        expect(json.status).toBe('ok');
        expect(json.state).toBe('INITIALIZING');
        expect(json.isReadyToTrade).toBe(false);
        expect(typeof json.timestamp).toBe('string');
        // Ensure zero sensitive internal fields or credentials are exposed
        expect(json).not.toHaveProperty('instanceId');
        expect(json).not.toHaveProperty('account');
        expect(json).not.toHaveProperty('apiKey');
        expect(json).not.toHaveProperty('apiSecret');
        expect(json).not.toHaveProperty('totalWalletBalance');
      }

      // 2. Non-GET /health and all trading/config/state endpoints reject missing or wrong Bearer token
      const postHealthUnauth = await originalFetch(`${baseUrl}/health`, { method: 'POST' });
      expect(postHealthUnauth.status).toBe(401);
      expect(await postHealthUnauth.json()).toEqual({ error: 'Unauthorized' });

      for (const reqSpec of [
        { path: '/state', method: 'GET' },
        { path: '/state?detail=1', method: 'GET' },
        { path: '/control', method: 'POST', body: JSON.stringify({ action: 'STOP_TRADING' }) },
        { path: '/unknown', method: 'GET' },
      ]) {
        const unauth = await originalFetch(`${baseUrl}${reqSpec.path}`, {
          method: reqSpec.method,
          body: reqSpec.body,
        });
        expect(unauth.status).toBe(401);
        expect(await unauth.json()).toEqual({ error: 'Unauthorized' });

        const wrongToken = await originalFetch(`${baseUrl}${reqSpec.path}`, {
          method: reqSpec.method,
          headers: { Authorization: 'Bearer wrong-token' },
          body: reqSpec.body,
        });
        expect(wrongToken.status).toBe(401);
      }

      // 3. Valid Bearer token grants access to /state and /control
      const stateAuthed = await originalFetch(`${baseUrl}/state`, {
        headers: { Authorization: 'Bearer railway-test-secret-key' },
      });
      expect(stateAuthed.status).toBe(200);
      const stateJson = (await stateAuthed.json()) as { state?: string; readiness?: { isReadyToTrade: boolean } };
      expect(stateJson.state).toBe('INITIALIZING');
      expect(stateJson.readiness?.isReadyToTrade).toBe(false);

      const startAuthed = await originalFetch(`${baseUrl}/control`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer railway-test-secret-key',
        },
        body: JSON.stringify({ action: 'START_TRADING' }),
      });
      expect(startAuthed.status).toBe(409); // Authenticated, blocked cleanly by readiness gate

      // 4. Symmetric quote / Bearer prefix normalization still requires exact secret match
      process.env.ENGINE_API_KEY = '  "Bearer railway-test-secret-key"  ';
      const normalizedAuthed = await originalFetch(`${baseUrl}/state`, {
        headers: { Authorization: 'Bearer railway-test-secret-key' },
      });
      expect(normalizedAuthed.status).toBe(200);

      const normalizedRejected = await originalFetch(`${baseUrl}/state`, {
        headers: { Authorization: 'Bearer wrong-token' },
      });
      expect(normalizedRejected.status).toBe(401);
    } finally {
      await engine.shutdown();
      if (prevKey === undefined) delete process.env.ENGINE_API_KEY;
      else process.env.ENGINE_API_KEY = prevKey;
    }
  });

  it('POST /api/engine/control and GET /api/dashboard return clear non-secret Arabic diagnostics when Railway responds 401 Unauthorized', async () => {
    const prevUrl = process.env.ENGINE_URL;
    const prevKey = process.env.ENGINE_API_KEY;

    try {
      process.env.ENGINE_URL = '"https://engine.railway.test/"';
      delete process.env.ENGINE_API_KEY;

      mockResolver.resolveServerBinanceClient.mockResolvedValue({
        client: {
          hasCredentials: () => true,
          verifyCredentialsAndPermissions: vi.fn(async () => ({
            valid: true,
            canTrade: true,
            canWithdraw: false,
          })),
        },
        source: 'supabase',
        maskedKey: 'AbCd****WxYz',
      });

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === 'https://engine.railway.test/control' || url === 'https://engine.railway.test/state') {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
        }
        return new Response(JSON.stringify({}), { status: 500 });
      }) as typeof fetch;

      // Case A: Vercel missing ENGINE_API_KEY
      const missingKeyStart = await controlEngine(
        new NextRequest('http://localhost/api/engine/control', {
          method: 'POST',
          body: JSON.stringify({ action: 'START_TRADING' }),
        })
      );
      expect(missingKeyStart.status).toBe(401);
      const missingKeyJson = await missingKeyStart.json();
      expect(missingKeyJson.ok).toBe(false);
      expect(missingKeyJson.engineAuthError).toBe(true);
      expect(missingKeyJson.error).toContain('ENGINE_API_KEY');
      expect(missingKeyJson.error).toContain('Vercel');

      // Case B: Vercel has ENGINE_API_KEY, but Railway mismatches
      process.env.ENGINE_API_KEY = '  "Bearer super-secret-should-never-leak"  ';
      const mismatchStart = await controlEngine(
        new NextRequest('http://localhost/api/engine/control', {
          method: 'POST',
          body: JSON.stringify({ action: 'START_TRADING' }),
        })
      );
      expect(mismatchStart.status).toBe(401);
      const mismatchJson = await mismatchStart.json();
      expect(mismatchJson.ok).toBe(false);
      expect(mismatchJson.engineAuthError).toBe(true);
      expect(mismatchJson.error).toContain('401 Unauthorized');
      expect(JSON.stringify(mismatchJson)).not.toContain('super-secret-should-never-leak');

      // STOP_TRADING still succeeds gracefully while reporting engineAuthError warning
      const stopMismatch = await controlEngine(
        new NextRequest('http://localhost/api/engine/control', {
          method: 'POST',
          body: JSON.stringify({ action: 'STOP_TRADING' }),
        })
      );
      expect(stopMismatch.status).toBe(200);
      const stopJson = await stopMismatch.json();
      expect(stopJson.ok).toBe(true);
      expect(stopJson.engineForwarded).toBe(false);
      expect(stopJson.engineAuthError).toBe(true);
      expect(stopJson.warning).toContain('ENGINE_API_KEY');
      expect(JSON.stringify(stopJson)).not.toContain('super-secret-should-never-leak');

      // GET /api/dashboard exposes non-secret engineAuthError flag & message on 401 from /state
      const dashResp = await getDashboard(new NextRequest('http://localhost/api/dashboard'));
      expect(dashResp.status).toBe(200);
      const dashJson = await dashResp.json();
      expect(dashJson.source).toBe('vercel_direct');
      expect(dashJson.engineAuthError).toBe(true);
      expect(dashJson.engineApiKeyConfigured).toBe(true);
      expect(dashJson.engineAuthMessage).toContain('ENGINE_API_KEY');
      expect(JSON.stringify(dashJson)).not.toContain('super-secret-should-never-leak');
    } finally {
      if (prevUrl === undefined) delete process.env.ENGINE_URL;
      else process.env.ENGINE_URL = prevUrl;
      if (prevKey === undefined) delete process.env.ENGINE_API_KEY;
      else process.env.ENGINE_API_KEY = prevKey;
    }
  });
});
