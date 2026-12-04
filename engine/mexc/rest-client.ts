import crypto from 'node:crypto';
import type { ExchangeOpenOrder, ExchangePlaceOrderParams, ExchangePlacedOrderResult, ExchangeRestClient, ExchangeUserTrade, ExchangeVerifyResult, ExchangeIncomeRecord } from '../exchange/types';
import type {
  AccountSnapshot,
  Candle,
  ContractSpec,
  ExchangeCapabilities,
  ExchangeId,
  LeverageBracket,
  OpenPositionState,
  OrderBookLevel,
  Timeframe,
} from '../types';
import type { RateLimitState } from '../binance/rest-client';
import { logEvent } from '../utils/logger';
import {
  normalizeMexcSymbol,
  parseMexcContractSpec,
  toMexcKlineInterval,
  type RawMexcContractDetail,
} from './filters';

export class MexcApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: number,
    message: string,
    public readonly endpoint: string
  ) {
    super(`MEXC API Error [${status}/${code}] on ${endpoint}: ${message}`);
    this.name = 'MexcApiError';
  }
}

export interface MexcClientOptions {
  apiKey?: string;
  apiSecret?: string;
  baseUrl?: string;
  spotBaseUrl?: string;
}

interface MexcEnvelope<T> {
  success?: boolean;
  code: number;
  data?: T;
  message?: string;
  msg?: string;
}

export class MexcFuturesRestClient implements ExchangeRestClient {
  public readonly exchangeId: ExchangeId = 'mexc';
  private readonly baseUrl: string;
  private readonly spotBaseUrl: string;
  private apiKey: string;
  private apiSecret: string;
  private timeOffsetMs = 0;
  private lastTimeSyncAt = 0;
  private contractSizeCache = new Map<string, number>();
  private lastCapabilities: ExchangeCapabilities | null = null;
  private rateLimit: RateLimitState = {
    usedWeight1m: 0,
    orderCount10s: 0,
    orderCount1m: 0,
    bannedUntil: 0,
    lastUpdatedAt: 0,
  };

  constructor(opts: MexcClientOptions = {}) {
    this.apiKey = (opts.apiKey ?? process.env.MEXC_API_KEY ?? '').trim();
    this.apiSecret = (opts.apiSecret ?? process.env.MEXC_API_SECRET ?? '').trim();
    this.baseUrl = (opts.baseUrl ?? process.env.MEXC_FUTURES_BASE_URL ?? 'https://contract.mexc.com').replace(
      /\/+$/,
      ''
    );
    this.spotBaseUrl = (opts.spotBaseUrl ?? process.env.MEXC_SPOT_BASE_URL ?? 'https://api.mexc.com').replace(
      /\/+$/,
      ''
    );
  }

  public hasCredentials(): boolean {
    return Boolean(this.apiKey && this.apiSecret);
  }

  public updateCredentials(apiKey: string, apiSecret: string): void {
    this.apiKey = apiKey.trim();
    this.apiSecret = apiSecret.trim();
    this.lastCapabilities = null;
  }

  public getRateLimitState(): RateLimitState {
    return { ...this.rateLimit };
  }

  public getTimeOffsetMs(): number {
    return this.timeOffsetMs;
  }

  public getCapabilities(): ExchangeCapabilities | null {
    return this.lastCapabilities;
  }

  /**
   * MEXC Futures OpenAPI v1 HMAC-SHA256 signing:
   * signature = lowercase hex(HMAC_SHA256(secret, apiKey + reqTime + paramString))
   */
  public signFuturesRequest(reqTime: string, paramString: string): string {
    if (!this.apiSecret || !this.apiKey) {
      throw new Error('MEXC API credentials are not configured.');
    }
    const target = `${this.apiKey}${reqTime}${paramString}`;
    return crypto.createHmac('sha256', this.apiSecret).update(target).digest('hex').toLowerCase();
  }

  public buildPrivateWsLoginPayload(): { apiKey: string; reqTime: string; signature: string } {
    const reqTime = String(Date.now() + this.timeOffsetMs);
    return {
      apiKey: this.apiKey,
      reqTime,
      signature: this.signFuturesRequest(reqTime, ''),
    };
  }

  private buildSortedQueryString(params: Record<string, string | number | boolean | undefined> = {}): string {
    const entries = Object.entries(params)
      .filter(([, val]) => val !== undefined && val !== null)
      .sort(([a], [b]) => a.localeCompare(b));
    return entries.map(([k, v]) => `${k}=${String(v)}`).join('&');
  }

  private assertNotRateLimited(): void {
    if (this.rateLimit.bannedUntil > Date.now()) {
      const waitSec = Math.ceil((this.rateLimit.bannedUntil - Date.now()) / 1000);
      throw new Error(`MEXC rate limit cooldown active for ${waitSec}s.`);
    }
  }

  public async syncServerTime(): Promise<number> {
    const t0 = Date.now();
    const res = await this.requestPublic<number>('/api/v1/contract/ping');
    const t1 = Date.now();
    const rtt = t1 - t0;
    const serverTime = Number(res) > 1_000_000_000_000 ? Number(res) : Date.now();
    this.timeOffsetMs = serverTime - (t0 + Math.floor(rtt / 2));
    this.lastTimeSyncAt = Date.now();
    logEvent('INFO', 'mexc_rest', 'Synchronized server time with MEXC Futures', {
      timeOffsetMs: this.timeOffsetMs,
      rttMs: rtt,
    });
    return this.timeOffsetMs;
  }

  private async ensureTimeSynced(): Promise<void> {
    if (Date.now() - this.lastTimeSyncAt > 15 * 60 * 1000) {
      await this.syncServerTime();
    }
  }

  public async requestPublic<T>(
    path: string,
    params: Record<string, string | number | boolean | undefined> = {}
  ): Promise<T> {
    this.assertNotRateLimited();
    const qs = this.buildSortedQueryString(params);
    const url = qs ? `${this.baseUrl}${path}?${qs}` : `${this.baseUrl}${path}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
    });

    this.rateLimit.lastUpdatedAt = Date.now();
    this.rateLimit.usedWeight1m += 1;

    if (res.status === 429) {
      this.rateLimit.bannedUntil = Date.now() + 15_000;
      throw new MexcApiError(429, 429, 'Rate limit exceeded', path);
    }

    const bodyText = await res.text();
    let parsed: MexcEnvelope<T>;
    try {
      parsed = JSON.parse(bodyText) as MexcEnvelope<T>;
    } catch {
      throw new MexcApiError(res.status, -1, bodyText || `HTTP ${res.status}`, path);
    }

    if (!res.ok || (parsed.code !== undefined && parsed.code !== 0) || parsed.success === false) {
      throw new MexcApiError(
        res.status,
        parsed.code ?? -1,
        parsed.message ?? parsed.msg ?? `HTTP ${res.status}`,
        path
      );
    }

    return parsed.data as T;
  }

  public async requestSigned<T>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    params: Record<string, unknown> | Array<Record<string, unknown>> = {},
    retryOnTimestampDrift = true
  ): Promise<T> {
    if (!this.hasCredentials()) {
      throw new Error('MEXC API credentials are not configured.');
    }
    this.assertNotRateLimited();
    await this.ensureTimeSynced();

    const reqTime = String(Date.now() + this.timeOffsetMs);
    const isPost = method === 'POST';
    let paramString = '';

    if (Array.isArray(params)) {
      paramString = isPost ? JSON.stringify(params) : '';
    } else {
      const cleanParams: Record<string, string | number | boolean | unknown> = {};
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null) cleanParams[k] = v;
      }
      paramString = isPost
        ? Object.keys(cleanParams).length > 0
          ? JSON.stringify(cleanParams)
          : ''
        : this.buildSortedQueryString(cleanParams as Record<string, string | number | boolean | undefined>);
    }

    const signature = this.signFuturesRequest(reqTime, paramString);
    const url = !isPost && paramString ? `${this.baseUrl}${path}?${paramString}` : `${this.baseUrl}${path}`;

    const res = await fetch(url, {
      method,
      headers: {
        ApiKey: this.apiKey,
        'Request-Time': reqTime,
        Signature: signature,
        'Content-Type': 'application/json',
      },
      body: isPost ? paramString || '{}' : undefined,
      cache: 'no-store',
    });

    this.rateLimit.lastUpdatedAt = Date.now();
    this.rateLimit.usedWeight1m += 1;

    if (res.status === 429) {
      this.rateLimit.bannedUntil = Date.now() + 15_000;
    }

    const bodyText = await res.text();
    let parsed: MexcEnvelope<T>;
    try {
      parsed = JSON.parse(bodyText) as MexcEnvelope<T>;
    } catch {
      throw new MexcApiError(res.status, -1, bodyText || `HTTP ${res.status}`, path);
    }

    if (!res.ok || (parsed.code !== undefined && parsed.code !== 0) || parsed.success === false) {
      const code = parsed.code ?? -1;
      const msg = parsed.message ?? parsed.msg ?? `HTTP ${res.status}`;
      // Timestamp / request-time window errors on MEXC (700003 / 602 request expired)
      if ((code === 700003 || msg.toLowerCase().includes('request-time')) && retryOnTimestampDrift) {
        await this.syncServerTime();
        return this.requestSigned<T>(method, path, params, false);
      }
      throw new MexcApiError(res.status, code, msg, path);
    }

    return parsed.data as T;
  }

  private async probeSpotPermissionsBestEffort(): Promise<{
    available: boolean;
    withdrawEnabled: boolean;
    canTradeSpot?: boolean;
    permissions?: string[];
  }> {
    try {
      const timestamp = Date.now() + this.timeOffsetMs;
      const qs = `recvWindow=5000&timestamp=${timestamp}`;
      const sig = crypto.createHmac('sha256', this.apiSecret).update(qs).digest('hex').toLowerCase();
      const resp = await fetch(`${this.spotBaseUrl}/api/v3/account?${qs}&signature=${sig}`, {
        headers: { 'X-MEXC-APIKEY': this.apiKey },
        cache: 'no-store',
        signal: AbortSignal.timeout(4000),
      });
      if (!resp.ok) return { available: false, withdrawEnabled: false };
      const data = (await resp.json()) as {
        canTrade?: boolean;
        canWithdraw?: boolean;
        permissions?: string[];
      };
      const perms = Array.isArray(data.permissions) ? data.permissions.map((p) => String(p).toUpperCase()) : [];
      // Only treat explicit API-key withdrawal permission flags as unsafe withdrawal enablement.
      const withdrawPermExplicit =
        perms.includes('WITHDRAW') || perms.includes('ENABLE_WITHDRAW') || perms.includes('SPOT_WITHDRAW');
      return {
        available: true,
        withdrawEnabled: withdrawPermExplicit,
        canTradeSpot: Boolean(data.canTrade),
        permissions: perms,
      };
    } catch {
      return { available: false, withdrawEnabled: false };
    }
  }

  public async getServerEgressIp(): Promise<string | null> {
    try {
      const resp = await fetch('https://api.ipify.org?format=json', {
        cache: 'no-store',
        signal: AbortSignal.timeout(3000),
      });
      if (!resp.ok) return null;
      const data = (await resp.json()) as { ip?: string };
      return data.ip ?? null;
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Public Market Data Endpoints
  // ---------------------------------------------------------------------------
  public async getExchangeInfo(): Promise<Map<string, ContractSpec>> {
    const raw = await this.requestPublic<RawMexcContractDetail[] | RawMexcContractDetail>('/api/v1/contract/detail');
    const list = Array.isArray(raw) ? raw : [raw];
    const specs = new Map<string, ContractSpec>();

    for (const item of list) {
      if (!item || item.quoteCoin !== 'USDT' || item.state !== 0) continue;
      const spec = parseMexcContractSpec(item);
      this.contractSizeCache.set(spec.symbol, spec.contractSize ?? 1);
      specs.set(spec.symbol, spec);
    }
    return specs;
  }

  public async getDepth(
    symbol: string,
    limit: 5 | 10 | 20 | 50 | 100 | 500 | 1000 = 100
  ): Promise<{ lastUpdateId: number; bids: OrderBookLevel[]; asks: OrderBookLevel[] }> {
    const mexcSym = normalizeMexcSymbol(symbol);
    const safeLimit = Math.min(100, limit);
    const raw = await this.requestPublic<{
      version?: number;
      timestamp?: number;
      bids: Array<[number | string, number | string, number?]>;
      asks: Array<[number | string, number | string, number?]>;
    }>(`/api/v1/contract/depth/${encodeURIComponent(mexcSym)}`, { limit: safeLimit });

    return {
      lastUpdateId: Number(raw.version ?? raw.timestamp ?? Date.now()),
      bids: (raw.bids ?? []).map((b) => ({ price: Number(b[0]), qty: Number(b[1]) })),
      asks: (raw.asks ?? []).map((a) => ({ price: Number(a[0]), qty: Number(a[1]) })),
    };
  }

  public async getKlines(
    symbol: string,
    interval: Timeframe,
    limit = 200,
    startTime?: number,
    endTime?: number
  ): Promise<Candle[]> {
    const mexcSym = normalizeMexcSymbol(symbol);
    const mexcInterval = toMexcKlineInterval(interval);
    const intervalSec =
      interval === '1m' ? 60 : interval === '5m' ? 300 : interval === '15m' ? 900 : interval === '1h' ? 3600 : 86400;

    const endSec = endTime ? Math.floor(endTime / 1000) : Math.floor(Date.now() / 1000);
    const startSec = startTime
      ? Math.floor(startTime / 1000)
      : Math.max(0, endSec - Math.min(2000, limit + 5) * intervalSec);

    const raw = await this.requestPublic<{
      time: number[];
      open: number[];
      close: number[];
      high: number[];
      low: number[];
      vol: number[];
      amount: number[];
      realOpen?: number[];
      realClose?: number[];
    }>(`/api/v1/contract/kline/${encodeURIComponent(mexcSym)}`, {
      interval: mexcInterval,
      start: startSec,
      end: endSec,
    });

    const times = raw.time ?? [];
    const nowMs = Date.now();
    const out: Candle[] = [];
    for (let i = 0; i < times.length; i++) {
      const openTimeMs = times[i] > 1_000_000_000_000 ? times[i] : times[i] * 1000;
      const closeTimeMs = openTimeMs + intervalSec * 1000 - 1;
      const open = Number(raw.open?.[i] ?? 0);
      const close = Number(raw.close?.[i] ?? 0);
      const high = Number(raw.high?.[i] ?? 0);
      const low = Number(raw.low?.[i] ?? 0);
      const vol = Number(raw.vol?.[i] ?? 0);
      const quoteVol = Number(raw.amount?.[i] ?? vol * close);

      if (!Number.isFinite(close) || close <= 0) continue;

      // Approximate taker buy share from bar direction when raw takerBuy is omitted by MEXC REST kline
      const range = Math.max(1e-9, high - low);
      const bullishShare = Math.min(0.85, Math.max(0.15, 0.5 + ((close - open) / range) * 0.35));
      out.push({
        openTime: openTimeMs,
        closeTime: closeTimeMs,
        open,
        high,
        low,
        close,
        volume: vol,
        quoteVolume: quoteVol,
        trades: 0,
        takerBuyBaseVolume: vol * bullishShare,
        takerBuyQuoteVolume: quoteVol * bullishShare,
        isClosed: closeTimeMs <= nowMs,
      });
    }

    return out.slice(-limit);
  }

  public async getTicker24hr(): Promise<
    Array<{
      symbol: string;
      priceChangePercent: number;
      lastPrice: number;
      volume: number;
      quoteVolume: number;
    }>
  > {
    const raw = await this.requestPublic<
      Array<{
        symbol: string;
        lastPrice: number;
        riseFallRate: number;
        volume24: number;
        amount24: number;
      }>
    >('/api/v1/contract/ticker');

    const list = Array.isArray(raw) ? raw : [];
    return list.map((r) => ({
      symbol: r.symbol,
      priceChangePercent: Number(r.riseFallRate ?? 0) * 100,
      lastPrice: Number(r.lastPrice ?? 0),
      volume: Number(r.volume24 ?? 0),
      quoteVolume: Number(r.amount24 ?? 0),
    }));
  }

  public async getPremiumIndex(): Promise<
    Array<{
      symbol: string;
      markPrice: number;
      indexPrice: number;
      lastFundingRate: number;
      nextFundingTime: number;
    }>
  > {
    const raw = await this.requestPublic<
      Array<{
        symbol: string;
        fairPrice: number;
        lastPrice: number;
        indexPrice: number;
        fundingRate: number;
        timestamp?: number;
      }>
    >('/api/v1/contract/ticker');

    const list = Array.isArray(raw) ? raw : [];
    const next8h = Math.ceil(Date.now() / (8 * 3600_000)) * (8 * 3600_000);
    return list.map((r) => ({
      symbol: r.symbol,
      markPrice: Number(r.fairPrice || r.lastPrice || 0),
      indexPrice: Number(r.indexPrice || r.lastPrice || 0),
      lastFundingRate: Number(r.fundingRate ?? 0),
      nextFundingTime: next8h,
    }));
  }

  // ---------------------------------------------------------------------------
  // Private Verification, Capabilities Probe, Account & Execution
  // ---------------------------------------------------------------------------
  public async verifyCredentialsAndPermissions(): Promise<ExchangeVerifyResult> {
    try {
      await this.syncServerTime();
      const [assets, egressIp, spotCheck] = await Promise.all([
        this.requestSigned<
          Array<{
            currency: string;
            availableBalance: number;
            equity: number;
            frozenBalance: number;
            positionMargin: number;
          }>
        >('GET', '/api/v1/private/account/assets'),
        this.getServerEgressIp(),
        this.probeSpotPermissionsBestEffort(),
      ]);

      const usdt = Array.isArray(assets) ? assets.find((a) => a.currency === 'USDT') : undefined;
      const totalWallet = Number(usdt?.equity ?? 0);
      const availBal = Number(usdt?.availableBalance ?? 0);

      if (spotCheck.withdrawEnabled) {
        return {
          valid: true,
          canTrade: false,
          canWithdraw: true,
          serverEgressIp: egressIp,
          feeTier: 0,
          totalWalletBalance: totalWallet,
          availableBalance: availBal,
          failedPermission: 'enableWithdrawals',
          permissions: {
            enableReading: true,
            enableFutures: true,
            enableWithdrawals: true,
          },
          error:
            'تم رفض المفتاح أمنياً: صلاحية السحب (Withdraw) مفعّلة على مفتاح MEXC API! يرجى تعطيل السحب فوراً.',
        };
      }

      const caps = await this.probeCapabilitiesFromAuthedAccount();
      this.lastCapabilities = caps;

      return {
        valid: true,
        canTrade: caps.futuresTradingVerified,
        canWithdraw: false,
        serverEgressIp: egressIp,
        feeTier: 0,
        totalWalletBalance: totalWallet,
        availableBalance: availBal,
        permissions: {
          enableReading: caps.accountReadReady,
          enableFutures: caps.futuresTradingVerified,
          enableWithdrawals: false,
          executionSupported: caps.executionSupported,
        },
        capabilities: caps,
        error: caps.executionSupported ? undefined : caps.diagnosticNote,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown MEXC verification failure';
      return {
        valid: false,
        canTrade: false,
        canWithdraw: false,
        feeTier: 0,
        totalWalletBalance: 0,
        availableBalance: 0,
        error: message,
      };
    }
  }

  private async probeCapabilitiesFromAuthedAccount(): Promise<ExchangeCapabilities> {
    let openOrdersOk = false;
    let stopOrdersOk = false;
    let positionMode: 'ONE_WAY' | 'HEDGE' | 'UNKNOWN' = 'UNKNOWN';
    let maintenanceOrRestricted = false;
    let note = '';

    try {
      await this.requestSigned('GET', '/api/v1/private/order/list/open_orders', { page_num: 1, page_size: 5 });
      openOrdersOk = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.toLowerCase().includes('maintenance') || msg.toLowerCase().includes('openapi') || msg.includes('510')) {
        maintenanceOrRestricted = true;
      }
      note = msg;
    }

    try {
      await this.requestSigned('GET', '/api/v1/private/stoporder/list/orders', { page_num: 1, page_size: 5 });
      stopOrdersOk = true;
    } catch {
      stopOrdersOk = false;
    }

    try {
      const modeRes = await this.requestSigned<number | { positionMode?: number }>(
        'GET',
        '/api/v1/private/position/position_mode'
      );
      const val = typeof modeRes === 'number' ? modeRes : Number(modeRes?.positionMode ?? 0);
      if (val === 1) positionMode = 'HEDGE';
      else if (val === 2) positionMode = 'ONE_WAY';
    } catch {
      positionMode = 'UNKNOWN';
    }

    const executionFlagAllowed = process.env.MEXC_EXECUTION_ENABLED !== 'false';
    const executionSupported = openOrdersOk && !maintenanceOrRestricted && executionFlagAllowed;
    if (!executionSupported && !note) {
      note = maintenanceOrRestricted
        ? 'MEXC OpenAPI Futures execution currently restricted or under maintenance; Scanner, Paper Trading, and ML continue autonomously.'
        : 'MEXC Futures order API unavailable; Paper Trading & ML active.';
    }

    return {
      exchangeId: 'mexc',
      restMarketReady: true,
      accountReadReady: true,
      futuresTradingVerified: openOrdersOk,
      executionSupported,
      withdrawDisabled: true,
      positionMode,
      supportedOrderTypes: ['MARKET', 'LIMIT', 'STOP_MARKET', 'TAKE_PROFIT_MARKET'],
      supportsAttachSlTp: true,
      supportsStandaloneStopOrders: stopOrdersOk,
      feeRatesAvailable: true,
      diagnosticNote: note || undefined,
      probedAt: Date.now(),
    };
  }

  public async probeCapabilities(): Promise<ExchangeCapabilities> {
    if (!this.hasCredentials()) {
      const caps: ExchangeCapabilities = {
        exchangeId: 'mexc',
        restMarketReady: true,
        accountReadReady: false,
        futuresTradingVerified: false,
        executionSupported: false,
        withdrawDisabled: true,
        positionMode: 'UNKNOWN',
        supportedOrderTypes: ['MARKET', 'LIMIT', 'STOP_MARKET', 'TAKE_PROFIT_MARKET'],
        supportsAttachSlTp: true,
        supportsStandaloneStopOrders: false,
        feeRatesAvailable: true,
        diagnosticNote: 'Public MEXC Futures scanner mode (credentials not configured)',
        probedAt: Date.now(),
      };
      this.lastCapabilities = caps;
      return caps;
    }

    const caps = await this.probeCapabilitiesFromAuthedAccount();
    this.lastCapabilities = caps;
    return caps;
  }

  public async getAccountSnapshot(): Promise<AccountSnapshot> {
    const assets = await this.requestSigned<
      Array<{
        currency: string;
        availableBalance: number;
        equity: number;
        frozenBalance: number;
        positionMargin: number;
        unrealized?: number;
      }>
    >('GET', '/api/v1/private/account/assets');

    const usdt = Array.isArray(assets) ? assets.find((a) => a.currency === 'USDT') : undefined;
    const totalWallet = Number(usdt?.equity ?? 0);
    const availBal = Number(usdt?.availableBalance ?? 0);
    const posMargin = Number(usdt?.positionMargin ?? 0);
    const unrealized = Number(usdt?.unrealized ?? 0);
    const canTrade = this.lastCapabilities ? this.lastCapabilities.executionSupported : true;

    return {
      exchangeId: 'mexc',
      connected: true,
      canTrade,
      canWithdraw: false,
      feeTier: 0,
      totalWalletBalance: totalWallet,
      availableBalance: availBal,
      totalUnrealizedProfit: unrealized,
      totalMarginBalance: totalWallet + unrealized,
      totalMaintMargin: 0,
      totalInitialMargin: posMargin,
      sessionRealizedPnl: 0,
      cumulativeRealizedPnl: 0,
      lastSyncedAt: Date.now(),
    };
  }

  public async getPositionRisk(symbol?: string): Promise<OpenPositionState[]> {
    const raw = await this.requestSigned<
      Array<{
        symbol: string;
        positionType: number; // 1 = long, 2 = short
        openType: number; // 1 = isolated, 2 = cross
        holdVol: number;
        openAvgPrice: number;
        liquidatePrice: number;
        leverage: number;
        im: number;
        realised?: number;
        holdAvgPrice?: number;
      }>
    >('GET', '/api/v1/private/position/open_positions', symbol ? { symbol: normalizeMexcSymbol(symbol) } : {});

    const list = Array.isArray(raw) ? raw : [];
    return list
      .filter((p) => Number(p.holdVol) > 0)
      .map((p) => {
        const contractSize = this.contractSizeCache.get(p.symbol) ?? 1;
        const entry = Number(p.openAvgPrice || p.holdAvgPrice || 0);
        return {
          exchangeId: 'mexc',
          symbol: p.symbol,
          direction: p.positionType === 2 ? 'SHORT' : 'LONG',
          positionSide: p.positionType === 2 ? 'SHORT' : 'LONG',
          contractSize,
          quantity: Number(p.holdVol),
          entryPrice: entry,
          markPrice: entry,
          liquidationPrice: Number(p.liquidatePrice || 0),
          leverage: Number(p.leverage || 1),
          marginType: p.openType === 2 ? 'CROSSED' : 'ISOLATED',
          initialMargin: Number(p.im || 0),
          unrealizedPnl: 0,
        };
      });
  }

  public async getLeverageBrackets(): Promise<Map<string, LeverageBracket[]>> {
    return new Map();
  }

  public async getCommissionRate(): Promise<{ maker: number; taker: number }> {
    return { maker: 0.0, taker: 0.0002 };
  }

  public async getIncomeHistory(
    incomeType?: 'REALIZED_PNL' | 'COMMISSION' | 'FUNDING_FEE',
    startTime?: number,
    limit = 100
  ): Promise<ExchangeIncomeRecord[]> {
    if (incomeType === 'FUNDING_FEE') return [];
    const raw = await this.requestSigned<
      Array<{
        symbol: string;
        profit?: number;
        fee?: number;
        updateTime: number;
        positionId?: number;
      }>
    >('GET', '/api/v1/private/position/list/history_positions', {
      page_num: 1,
      page_size: Math.min(100, limit),
    });

    const list = Array.isArray(raw) ? raw : [];
    return list
      .filter((r) => !startTime || Number(r.updateTime) >= startTime)
      .map((r, idx) => ({
        symbol: r.symbol,
        incomeType: incomeType ?? 'REALIZED_PNL',
        income: Number(r.profit ?? 0) - Math.abs(Number(r.fee ?? 0)),
        asset: 'USDT',
        time: Number(r.updateTime || Date.now()),
        tranId: Number(r.positionId ?? idx + 1),
      }));
  }

  public async getOpenOrders(symbol?: string): Promise<ExchangeOpenOrder[]> {
    const mexcSym = symbol ? normalizeMexcSymbol(symbol) : undefined;
    const openPath = mexcSym
      ? `/api/v1/private/order/list/open_orders/${encodeURIComponent(mexcSym)}`
      : '/api/v1/private/order/list/open_orders';

    const [limitOrders, stopOrders] = await Promise.all([
      this.requestSigned<
        Array<{
          orderId: number | string;
          externalOid?: string;
          symbol: string;
          side: number;
          orderType: number;
          vol: number;
          dealVol: number;
          price: number;
          state: number;
          createTime: number;
        }>
      >('GET', openPath, { page_num: 1, page_size: 100 }).catch(() => []),
      this.requestSigned<
        Array<{
          id: number | string;
          externalOid?: string;
          symbol: string;
          side: number;
          orderType: number;
          vol: number;
          triggerPrice: number;
          price: number;
          state: number;
          createTime: number;
        }>
      >('GET', '/api/v1/private/stoporder/list/orders', {
        ...(mexcSym ? { symbol: mexcSym } : {}),
        is_finished: 0,
        page_num: 1,
        page_size: 100,
      }).catch(() => []),
    ]);

    const mappedLimit: ExchangeOpenOrder[] = (Array.isArray(limitOrders) ? limitOrders : []).map((o) => {
      const isBuy = o.side === 1 || o.side === 2;
      const isClose = o.side === 2 || o.side === 4;
      return {
        orderId: Number(o.orderId),
        clientOrderId: o.externalOid ?? String(o.orderId),
        symbol: o.symbol,
        side: isBuy ? 'BUY' : 'SELL',
        type: o.orderType === 5 ? 'MARKET' : 'LIMIT',
        origQty: Number(o.vol),
        executedQty: Number(o.dealVol ?? 0),
        price: Number(o.price ?? 0),
        stopPrice: 0,
        reduceOnly: isClose,
        status: o.state === 2 ? 'NEW' : 'OPEN',
        time: Number(o.createTime ?? Date.now()),
      };
    });

    const mappedStop: ExchangeOpenOrder[] = (Array.isArray(stopOrders) ? stopOrders : []).map((o) => {
      const isBuy = o.side === 1 || o.side === 2;
      return {
        orderId: Number(o.id),
        clientOrderId: o.externalOid ?? String(o.id),
        symbol: o.symbol,
        side: isBuy ? 'BUY' : 'SELL',
        type: o.externalOid?.includes('_TP') ? 'TAKE_PROFIT_MARKET' : 'STOP_MARKET',
        origQty: Number(o.vol),
        executedQty: 0,
        price: Number(o.price ?? 0),
        stopPrice: Number(o.triggerPrice ?? 0),
        reduceOnly: true,
        status: 'NEW',
        time: Number(o.createTime ?? Date.now()),
      };
    });

    return [...mappedLimit, ...mappedStop];
  }

  public async getUserTrades(symbol: string, limit = 50, startTime?: number): Promise<ExchangeUserTrade[]> {
    const mexcSym = normalizeMexcSymbol(symbol);
    const raw = await this.requestSigned<
      Array<{
        id: number | string;
        orderId: number | string;
        symbol: string;
        side: number;
        price: number;
        vol: number;
        fee: number;
        feeCurrency?: string;
        profit?: number;
        taker?: boolean;
        timestamp: number;
      }>
    >('GET', '/api/v1/private/order/list/order_deals', {
      symbol: mexcSym,
      page_num: 1,
      page_size: Math.min(100, limit),
    }).catch(() => []);

    const contractMult = this.contractSizeCache.get(mexcSym) ?? 1;
    const list = Array.isArray(raw) ? raw : [];
    return list
      .filter((t) => !startTime || Number(t.timestamp) >= startTime)
      .map((t) => ({
        id: Number(t.id),
        orderId: Number(t.orderId),
        symbol: t.symbol,
        side: t.side === 1 || t.side === 2 ? 'BUY' : 'SELL',
        price: Number(t.price),
        qty: Number(t.vol),
        quoteQty: Number(t.price) * Number(t.vol) * contractMult,
        commission: Math.abs(Number(t.fee ?? 0)),
        commissionAsset: t.feeCurrency ?? 'USDT',
        realizedPnl: Number(t.profit ?? 0),
        maker: t.taker === false,
        time: Number(t.timestamp ?? Date.now()),
      }));
  }

  public async setMarginType(): Promise<void> {
    // MEXC Futures passes `openType` (1=Isolated, 2=Cross) directly on leverage & order submission
  }

  public async setLeverage(
    symbol: string,
    leverage: number,
    _symbolSpec?: ContractSpec,
    direction?: 'LONG' | 'SHORT',
    marginType: 'ISOLATED' | 'CROSSED' = 'ISOLATED'
  ): Promise<{ leverage: number; maxNotionalValue: string }> {
    const mexcSym = normalizeMexcSymbol(symbol);
    const openType = marginType === 'CROSSED' ? 2 : 1;
    const positionTypes: Array<1 | 2> =
      direction === 'LONG' ? [1] : direction === 'SHORT' ? [2] : [1, 2];

    for (const positionType of positionTypes) {
      try {
        await this.requestSigned('POST', '/api/v1/private/position/change_leverage', {
          symbol: mexcSym,
          leverage,
          openType,
          positionType,
        });
      } catch {
        // Ignore if single-mode / already set; leverage is also sent on order creation
      }
    }
    return { leverage, maxNotionalValue: '500000' };
  }

  private resolveMexcSideCode(params: ExchangePlaceOrderParams): 1 | 2 | 3 | 4 {
    if (params.reduceOnly || params.closePosition) {
      if (params.direction === 'SHORT' || params.side === 'BUY') return 2; // Close Short
      return 4; // Close Long
    }
    if (params.direction === 'SHORT' || params.side === 'SELL') return 3; // Open Short
    return 1; // Open Long
  }

  public async placeOrder(params: ExchangePlaceOrderParams): Promise<ExchangePlacedOrderResult> {
    const mexcSym = normalizeMexcSymbol(params.symbol);
    const sideCode = this.resolveMexcSideCode(params);
    const openType = params.marginType === 'CROSSED' ? 2 : 1;
    const parsedQty = Number(params.quantity);
    const vol = Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 1;

    if (params.type === 'STOP_MARKET' || params.type === 'TAKE_PROFIT_MARKET') {
      const triggerPrice = Number(params.stopPrice || 0);
      const isCloseLong = sideCode === 4;
      const trend =
        params.type === 'STOP_MARKET'
          ? isCloseLong
            ? 2 // trigger when price <= SL
            : 1 // trigger when price >= SL
          : isCloseLong
            ? 1 // TP long: price >= TP
            : 2; // TP short: price <= TP

      try {
        const planId = await this.requestSigned<number | string>('POST', '/api/v1/private/planorder/place/v2', {
          symbol: mexcSym,
          price: triggerPrice,
          vol,
          leverage: params.leverage ?? 5,
          side: sideCode,
          openType,
          triggerPrice,
          triggerType: 2, // 2 = fair/mark price
          executeCycle: 1, // 24h/active plan order
          orderType: 5, // Market execution at trigger
          trend,
          externalOid: params.newClientOrderId,
        });

        return {
          orderId: Number(planId || Date.now()),
          clientOrderId: params.newClientOrderId,
          symbol: mexcSym,
          status: 'NEW',
          origQty: String(vol),
          executedQty: '0',
          avgPrice: '0',
        };
      } catch (err) {
        this.markMaintenanceIfDetected(err);
        throw err;
      }
    }

    const body = {
      symbol: mexcSym,
      price: params.type === 'LIMIT' ? Number(params.price || 0) : undefined,
      vol,
      leverage: params.leverage ?? 5,
      side: sideCode,
      type: params.type === 'LIMIT' ? 1 : 5, // 5 = Market
      openType,
      externalOid: params.newClientOrderId,
    };

    try {
      let orderResp: { orderId?: string | number } | string | number;
      try {
        orderResp = await this.requestSigned('POST', '/api/v1/private/order/create', body);
      } catch (err) {
        if (err instanceof MexcApiError && err.status === 404) {
          orderResp = await this.requestSigned('POST', '/api/v1/private/order/submit', body);
        } else {
          throw err;
        }
      }

      const rawId = typeof orderResp === 'object' && orderResp !== null ? orderResp.orderId : orderResp;
      const orderIdNum = Number(rawId || Date.now());

      if (params.type === 'MARKET') {
        const queried = await this.queryOrderByClientId(mexcSym, params.newClientOrderId).catch(() => null);
        if (queried && Number(queried.executedQty) > 0) {
          return queried;
        }
      }

      return {
        orderId: orderIdNum,
        clientOrderId: params.newClientOrderId,
        symbol: mexcSym,
        status: params.type === 'MARKET' ? 'FILLED' : 'NEW',
        origQty: String(vol),
        executedQty: params.type === 'MARKET' ? String(vol) : '0',
        avgPrice: params.price ?? '0',
      };
    } catch (err) {
      this.markMaintenanceIfDetected(err);
      throw err;
    }
  }

  private markMaintenanceIfDetected(err: unknown): void {
    const msg = err instanceof Error ? err.message.toLowerCase() : '';
    if (
      this.lastCapabilities &&
      (msg.includes('maintenance') || msg.includes('openapi') || msg.includes('510') || msg.includes('not support'))
    ) {
      this.lastCapabilities = {
        ...this.lastCapabilities,
        executionSupported: false,
        diagnosticNote: err instanceof Error ? err.message : 'MEXC execution restricted/maintenance',
        probedAt: Date.now(),
      };
    }
  }

  public async queryOrderByClientId(symbol: string, origClientOrderId: string): Promise<ExchangePlacedOrderResult> {
    const mexcSym = normalizeMexcSymbol(symbol);
    try {
      const raw = await this.requestSigned<{
        orderId: number | string;
        externalOid?: string;
        symbol: string;
        vol: number;
        dealVol: number;
        dealAvgPrice: number;
        state: number;
      }>('GET', `/api/v1/private/order/external/${encodeURIComponent(mexcSym)}/${encodeURIComponent(origClientOrderId)}`);

      const status =
        raw.state === 3
          ? 'FILLED'
          : raw.state === 2
            ? Number(raw.dealVol) > 0
              ? 'PARTIALLY_FILLED'
              : 'NEW'
            : raw.state === 4
              ? 'CANCELED'
              : 'NEW';

      return {
        orderId: Number(raw.orderId),
        clientOrderId: raw.externalOid ?? origClientOrderId,
        symbol: raw.symbol || mexcSym,
        status,
        origQty: String(raw.vol ?? 0),
        executedQty: String(raw.dealVol ?? 0),
        avgPrice: String(raw.dealAvgPrice ?? 0),
      };
    } catch (err) {
      // Fallback: check open plan/stop orders if querying a conditional SL/TP clientOrderId
      const stops = await this.requestSigned<
        Array<{
          id: number | string;
          externalOid?: string;
          symbol: string;
          vol: number;
          state: number;
        }>
      >('GET', '/api/v1/private/stoporder/list/orders', { symbol: mexcSym, page_num: 1, page_size: 20 }).catch(
        () => []
      );
      const match = Array.isArray(stops)
        ? stops.find((s) => s.externalOid === origClientOrderId || String(s.id) === origClientOrderId)
        : undefined;
      if (match) {
        return {
          orderId: Number(match.id),
          clientOrderId: match.externalOid ?? origClientOrderId,
          symbol: match.symbol || mexcSym,
          status: match.state === 3 ? 'FILLED' : match.state === 4 ? 'CANCELED' : 'NEW',
          origQty: String(match.vol ?? 0),
          executedQty: '0',
          avgPrice: '0',
        };
      }
      throw err;
    }
  }

  public async cancelOrder(symbol: string, origClientOrderId: string): Promise<void> {
    const mexcSym = normalizeMexcSymbol(symbol);
    const open = await this.getOpenOrders(mexcSym).catch(() => []);
    const target = open.find((o) => o.clientOrderId === origClientOrderId || String(o.orderId) === origClientOrderId);
    if (!target) return;

    if (target.type.includes('STOP') || target.type.includes('TAKE_PROFIT')) {
      await this.requestSigned('POST', '/api/v1/private/planorder/cancel', [
        { symbol: mexcSym, orderId: String(target.orderId) },
      ]);
    } else {
      await this.requestSigned('POST', '/api/v1/private/order/cancel', {
        orderIds: [target.orderId],
      });
    }
  }

  public async cancelAllOpenOrders(symbol: string): Promise<void> {
    const mexcSym = normalizeMexcSymbol(symbol);
    await Promise.all([
      this.requestSigned('POST', '/api/v1/private/order/cancel_all', { symbol: mexcSym }).catch(() => undefined),
      this.requestSigned('POST', '/api/v1/private/planorder/cancel_all', { symbol: mexcSym }).catch(() => undefined),
    ]);
  }
}
