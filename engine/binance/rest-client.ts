import crypto from 'node:crypto';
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
import { logEvent } from '../utils/logger';

export class BinanceApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: number,
    message: string,
    public readonly endpoint: string
  ) {
    super(`Binance API Error [${status}/${code}] on ${endpoint}: ${message}`);
    this.name = 'BinanceApiError';
  }
}

export interface BinanceClientOptions {
  apiKey?: string;
  apiSecret?: string;
  baseUrl?: string;
  recvWindow?: number;
}

export interface RateLimitState {
  usedWeight1m: number;
  orderCount10s: number;
  orderCount1m: number;
  bannedUntil: number;
  lastUpdatedAt: number;
}

interface RawExchangeFilter {
  filterType: string;
  tickSize?: string;
  stepSize?: string;
  minQty?: string;
  maxQty?: string;
  notional?: string;
}

interface RawSymbolInfo {
  symbol: string;
  baseAsset: string;
  quoteAsset: string;
  contractType: string;
  status: string;
  pricePrecision: number;
  quantityPrecision: number;
  filters: RawExchangeFilter[];
}

export class BinanceFuturesRestClient {
  public readonly exchangeId: ExchangeId = 'binance';
  private readonly baseUrl: string;
  private readonly recvWindow: number;
  private apiKey: string;
  private apiSecret: string;
  private timeOffsetMs = 0;
  private lastTimeSyncAt = 0;
  private dualSidePosition: boolean | null = null;
  private lastCapabilities: ExchangeCapabilities | null = null;
  private cachedRestrictions: {
    data: {
      available: boolean;
      ipRestrict?: boolean;
      enableReading?: boolean;
      enableFutures?: boolean;
      enableWithdrawals?: boolean;
      enableInternalTransfer?: boolean;
      permitsUniversalTransfer?: boolean;
      enableSpotAndMarginTrading?: boolean;
      enableMargin?: boolean;
      errorCode?: number;
      error?: string;
    };
    fetchedAt: number;
  } | null = null;
  private rateLimit: RateLimitState = {
    usedWeight1m: 0,
    orderCount10s: 0,
    orderCount1m: 0,
    bannedUntil: 0,
    lastUpdatedAt: 0,
  };

  constructor(opts: BinanceClientOptions = {}) {
    this.apiKey = (opts.apiKey ?? process.env.BINANCE_API_KEY ?? '').trim();
    this.apiSecret = (opts.apiSecret ?? process.env.BINANCE_API_SECRET ?? '').trim();
    this.baseUrl = (opts.baseUrl ?? process.env.BINANCE_BASE_URL ?? 'https://fapi.binance.com').replace(/\/+$/, '');
    this.recvWindow = opts.recvWindow ?? 5000;
  }

  public hasCredentials(): boolean {
    return Boolean(this.apiKey && this.apiSecret);
  }

  public updateCredentials(apiKey: string, apiSecret: string): void {
    this.apiKey = apiKey.trim();
    this.apiSecret = apiSecret.trim();
    this.cachedRestrictions = null;
    this.dualSidePosition = null;
    this.lastCapabilities = null;
  }

  public getRateLimitState(): RateLimitState {
    return { ...this.rateLimit };
  }

  public getTimeOffsetMs(): number {
    return this.timeOffsetMs;
  }

  public signQueryString(queryString: string): string {
    if (!this.apiSecret) {
      throw new Error('Binance API Secret is not configured.');
    }
    return crypto.createHmac('sha256', this.apiSecret).update(queryString).digest('hex');
  }

  public async syncServerTime(): Promise<number> {
    const t0 = Date.now();
    const res = await this.requestPublic<{ serverTime: number }>('/fapi/v1/time');
    const t1 = Date.now();
    const rtt = t1 - t0;
    const estimatedClientAtServer = t0 + Math.floor(rtt / 2);
    this.timeOffsetMs = res.serverTime - estimatedClientAtServer;
    this.lastTimeSyncAt = Date.now();
    logEvent('INFO', 'binance_rest', 'Synchronized server time with Binance Futures', {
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

  private updateRateLimitHeaders(headers: Headers): void {
    const usedWeight = headers.get('x-mbx-used-weight-1m');
    const order10s = headers.get('x-mbx-order-count-10s');
    const order1m = headers.get('x-mbx-order-count-1m');
    if (usedWeight) this.rateLimit.usedWeight1m = Number(usedWeight);
    if (order10s) this.rateLimit.orderCount10s = Number(order10s);
    if (order1m) this.rateLimit.orderCount1m = Number(order1m);
    this.rateLimit.lastUpdatedAt = Date.now();
  }

  private assertNotBanned(): void {
    if (this.rateLimit.bannedUntil > Date.now()) {
      const waitSec = Math.ceil((this.rateLimit.bannedUntil - Date.now()) / 1000);
      throw new Error(`Binance IP rate limit cooldown active for ${waitSec}s.`);
    }
    if (this.rateLimit.usedWeight1m >= 2100) {
      throw new Error(`Binance 1m weight budget critically high (${this.rateLimit.usedWeight1m}/2400); throttling requests.`);
    }
  }

  public async requestPublic<T>(
    path: string,
    params: Record<string, string | number | boolean | undefined> = {}
  ): Promise<T> {
    this.assertNotBanned();
    const qs = this.buildQueryString(params);
    const url = qs ? `${this.baseUrl}${path}?${qs}` : `${this.baseUrl}${path}`;

    const res = await fetch(url, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
    });

    this.updateRateLimitHeaders(res.headers);

    if (!res.ok) {
      await this.handleHttpError(res, path);
    }

    return (await res.json()) as T;
  }

  public async requestSigned<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    params: Record<string, string | number | boolean | undefined> = {},
    retryOnTimestampDrift = true
  ): Promise<T> {
    if (!this.hasCredentials()) {
      throw new Error('Binance API credentials are not configured.');
    }
    this.assertNotBanned();
    await this.ensureTimeSynced();

    const timestamp = Date.now() + this.timeOffsetMs;
    const signedParams: Record<string, string | number | boolean | undefined> = {
      ...params,
      recvWindow: this.recvWindow,
      timestamp,
    };
    const qs = this.buildQueryString(signedParams);
    const signature = this.signQueryString(qs);
    const fullQs = `${qs}&signature=${signature}`;

    const url = `${this.baseUrl}${path}?${fullQs}`;
    const res = await fetch(url, {
      method,
      headers: {
        'X-MBX-APIKEY': this.apiKey,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      cache: 'no-store',
    });

    this.updateRateLimitHeaders(res.headers);

    if (!res.ok) {
      const bodyText = await res.text();
      let code = -1;
      let msg = bodyText;
      try {
        const parsed = JSON.parse(bodyText) as { code?: number; msg?: string };
        code = parsed.code ?? -1;
        msg = parsed.msg ?? bodyText;
      } catch {
        // non-JSON response
      }

      if (res.status === 429 || res.status === 418) {
        const retryAfter = Number(res.headers.get('retry-after') ?? (res.status === 418 ? '120' : '15'));
        this.rateLimit.bannedUntil = Date.now() + retryAfter * 1000;
      }

      // -1021: Timestamp outside recvWindow -> resync and retry once
      if (code === -1021 && retryOnTimestampDrift) {
        logEvent('WARN', 'binance_rest', 'Timestamp drift (-1021) detected; resyncing server time', { path });
        await this.syncServerTime();
        return this.requestSigned<T>(method, path, params, false);
      }

      throw new BinanceApiError(res.status, code, msg, path);
    }

    return (await res.json()) as T;
  }

  private async handleHttpError(res: Response, path: string): Promise<never> {
    const bodyText = await res.text();
    let code = -1;
    let msg = bodyText;
    try {
      const parsed = JSON.parse(bodyText) as { code?: number; msg?: string };
      code = parsed.code ?? -1;
      msg = parsed.msg ?? bodyText;
    } catch {
      // ignore
    }
    if (res.status === 429 || res.status === 418) {
      const retryAfter = Number(res.headers.get('retry-after') ?? (res.status === 418 ? '120' : '15'));
      this.rateLimit.bannedUntil = Date.now() + retryAfter * 1000;
    }
    throw new BinanceApiError(res.status, code, msg, path);
  }

  private buildQueryString(params: Record<string, string | number | boolean | undefined>): string {
    const search = new URLSearchParams();
    for (const [key, val] of Object.entries(params)) {
      if (val !== undefined && val !== null) {
        search.append(key, String(val));
      }
    }
    return search.toString();
  }

  // ---------------------------------------------------------------------------
  // Public Market Data Endpoints
  // ---------------------------------------------------------------------------
  public async getExchangeInfo(): Promise<Map<string, ContractSpec>> {
    const data = await this.requestPublic<{ symbols: RawSymbolInfo[] }>('/fapi/v1/exchangeInfo');
    const specs = new Map<string, ContractSpec>();

    for (const sym of data.symbols) {
      if (sym.contractType !== 'PERPETUAL' || sym.quoteAsset !== 'USDT' || sym.status !== 'TRADING') {
        continue;
      }
      const priceFilter = sym.filters.find((f) => f.filterType === 'PRICE_FILTER');
      const lotFilter = sym.filters.find((f) => f.filterType === 'LOT_SIZE');
      const marketLotFilter = sym.filters.find((f) => f.filterType === 'MARKET_LOT_SIZE');
      const minNotionalFilter = sym.filters.find((f) => f.filterType === 'MIN_NOTIONAL');

      const tickSizeStr = priceFilter?.tickSize ?? '0.01';
      const stepSizeStr = lotFilter?.stepSize ?? '0.001';

      specs.set(sym.symbol, {
        exchangeId: 'binance',
        symbol: sym.symbol,
        baseAsset: sym.baseAsset,
        quoteAsset: sym.quoteAsset,
        contractType: sym.contractType,
        status: sym.status,
        contractSize: 1,
        pricePrecision: sym.pricePrecision,
        quantityPrecision: sym.quantityPrecision,
        tickSize: Number(tickSizeStr),
        tickSizeStr,
        stepSize: Number(stepSizeStr),
        stepSizeStr,
        minQty: Number(lotFilter?.minQty ?? '0.001'),
        maxQty: Number(lotFilter?.maxQty ?? '1000000'),
        marketStepSize: Number(marketLotFilter?.stepSize ?? stepSizeStr),
        marketMinQty: Number(marketLotFilter?.minQty ?? lotFilter?.minQty ?? '0.001'),
        minNotional: Number(minNotionalFilter?.notional ?? '5'),
        // Conservative official default taker/maker before account commissionRate sync
        makerCommissionRate: 0.0002,
        takerCommissionRate: 0.0005,
        leverageBrackets: [],
        maxLeverage: 20,
        fundingRate: 0,
        nextFundingTime: 0,
        updatedAt: Date.now(),
      });
    }
    return specs;
  }

  public async getDepth(
    symbol: string,
    limit: 5 | 10 | 20 | 50 | 100 | 500 | 1000 = 1000
  ): Promise<{ lastUpdateId: number; bids: OrderBookLevel[]; asks: OrderBookLevel[] }> {
    const raw = await this.requestPublic<{
      lastUpdateId: number;
      bids: [string, string][];
      asks: [string, string][];
    }>('/fapi/v1/depth', { symbol, limit });

    return {
      lastUpdateId: raw.lastUpdateId,
      bids: raw.bids.map(([p, q]) => ({ price: Number(p), qty: Number(q) })),
      asks: raw.asks.map(([p, q]) => ({ price: Number(p), qty: Number(q) })),
    };
  }

  public async getKlines(
    symbol: string,
    interval: Timeframe,
    limit = 200,
    startTime?: number,
    endTime?: number
  ): Promise<Candle[]> {
    const raw = await this.requestPublic<
      [number, string, string, string, string, string, number, string, number, string, string, string][]
    >('/fapi/v1/klines', { symbol, interval, limit, startTime, endTime });

    const now = Date.now();
    return raw.map((row) => ({
      openTime: row[0],
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volume: Number(row[5]),
      closeTime: row[6],
      quoteVolume: Number(row[7]),
      trades: row[8],
      takerBuyBaseVolume: Number(row[9]),
      takerBuyQuoteVolume: Number(row[10]),
      isClosed: row[6] <= now,
    }));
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
        priceChangePercent: string;
        lastPrice: string;
        volume: string;
        quoteVolume: string;
      }>
    >('/fapi/v1/ticker/24hr');

    return raw.map((r) => ({
      symbol: r.symbol,
      priceChangePercent: Number(r.priceChangePercent),
      lastPrice: Number(r.lastPrice),
      volume: Number(r.volume),
      quoteVolume: Number(r.quoteVolume),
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
        markPrice: string;
        indexPrice: string;
        lastFundingRate: string;
        nextFundingTime: number;
      }>
    >('/fapi/v1/premiumIndex');

    return raw.map((r) => ({
      symbol: r.symbol,
      markPrice: Number(r.markPrice),
      indexPrice: Number(r.indexPrice),
      lastFundingRate: Number(r.lastFundingRate),
      nextFundingTime: r.nextFundingTime,
    }));
  }

  public async getOpenInterest(symbol: string): Promise<number> {
    const raw = await this.requestPublic<{ openInterest: string }>('/fapi/v1/openInterest', { symbol });
    return Number(raw.openInterest);
  }

  public async getOpenInterestHist(
    symbol: string,
    period: '5m' | '15m' | '1h' = '5m',
    limit = 10
  ): Promise<Array<{ timestamp: number; sumOpenInterest: number; sumOpenInterestValue: number }>> {
    const raw = await this.requestPublic<
      Array<{ symbol: string; sumOpenInterest: string; sumOpenInterestValue: string; timestamp: number }>
    >('/futures/data/openInterestHist', { symbol, period, limit });

    return raw.map((r) => ({
      timestamp: r.timestamp,
      sumOpenInterest: Number(r.sumOpenInterest),
      sumOpenInterestValue: Number(r.sumOpenInterestValue),
    }));
  }

  // ---------------------------------------------------------------------------
  // Private Account, Permissions, IP Verification, Positions & Execution
  // ---------------------------------------------------------------------------
  public async getApiKeyRestrictions(): Promise<{
    available: boolean;
    ipRestrict?: boolean;
    enableReading?: boolean;
    enableFutures?: boolean;
    enableWithdrawals?: boolean;
    enableInternalTransfer?: boolean;
    permitsUniversalTransfer?: boolean;
    enableSpotAndMarginTrading?: boolean;
    enableMargin?: boolean;
    errorCode?: number;
    error?: string;
  }> {
    if (!this.hasCredentials()) return { available: false, error: 'Missing API credentials' };
    try {
      await this.ensureTimeSynced();
      const timestamp = Date.now() + this.timeOffsetMs;
      const qs = this.buildQueryString({ recvWindow: this.recvWindow, timestamp });
      const sig = this.signQueryString(qs);
      const spotBase = this.baseUrl.includes('testnet')
        ? 'https://testnet.binance.vision'
        : 'https://api.binance.com';
      const resp = await fetch(`${spotBase}/sapi/v1/account/apiRestrictions?${qs}&signature=${sig}`, {
        headers: { 'X-MBX-APIKEY': this.apiKey },
        cache: 'no-store',
        signal: AbortSignal.timeout(4000),
      });
      if (!resp.ok) {
        let errorCode: number | undefined;
        let errorMsg = `HTTP ${resp.status}`;
        try {
          const errJson = (await resp.json()) as { code?: number; msg?: string };
          if (typeof errJson.code === 'number') errorCode = errJson.code;
          if (errJson.msg) errorMsg = `${errJson.msg}${errorCode !== undefined ? ` (${errorCode})` : ''}`;
        } catch {
          // keep HTTP status fallback
        }
        return { available: false, errorCode, error: errorMsg };
      }
      const data = (await resp.json()) as {
        ipRestrict?: boolean;
        enableReading?: boolean;
        enableFutures?: boolean;
        enableWithdrawals?: boolean;
        enableInternalTransfer?: boolean;
        permitsUniversalTransfer?: boolean;
        enableSpotAndMarginTrading?: boolean;
        enableMargin?: boolean;
      };
      const result = {
        available: true,
        ipRestrict: Boolean(data.ipRestrict),
        // Calling /sapi/v1/account/apiRestrictions itself requires Read permission; treat omitted enableReading as true unless explicitly false.
        enableReading: data.enableReading !== undefined ? Boolean(data.enableReading) : true,
        enableFutures: Boolean(data.enableFutures),
        enableWithdrawals: Boolean(data.enableWithdrawals),
        enableInternalTransfer: Boolean(data.enableInternalTransfer),
        permitsUniversalTransfer: Boolean(data.permitsUniversalTransfer),
        enableSpotAndMarginTrading: Boolean(data.enableSpotAndMarginTrading),
        enableMargin: Boolean(data.enableMargin),
      };
      this.cachedRestrictions = { data: result, fetchedAt: Date.now() };
      return result;
    } catch (err) {
      return {
        available: false,
        error: err instanceof Error ? err.message : 'Failed to query apiRestrictions',
      };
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

  public async syncPositionMode(): Promise<'ONE_WAY' | 'HEDGE'> {
    if (!this.hasCredentials()) return 'ONE_WAY';
    try {
      const res = await this.requestSigned<{ dualSidePosition?: boolean }>('GET', '/fapi/v1/positionSide/dual');
      if (typeof res?.dualSidePosition === 'boolean') {
        this.dualSidePosition = res.dualSidePosition;
        const mode = res.dualSidePosition ? 'HEDGE' : 'ONE_WAY';
        if (this.lastCapabilities) {
          this.lastCapabilities = { ...this.lastCapabilities, positionMode: mode };
        }
        return mode;
      }
    } catch {
      // Fallback safely to One-Way when endpoint unavailable
    }
    return this.dualSidePosition ? 'HEDGE' : 'ONE_WAY';
  }

  public async verifyCredentialsAndPermissions(): Promise<{
    valid: boolean;
    canTrade: boolean;
    canWithdraw: boolean;
    ipRestricted?: boolean;
    serverEgressIp?: string | null;
    feeTier: number;
    totalWalletBalance: number;
    availableBalance: number;
    failedPermission?:
      | 'enableWithdrawals'
      | 'enableFutures'
      | 'enableReading'
      | 'account.canTrade'
      | 'apiRestrictions';
    permissions?: {
      enableReading: boolean;
      enableFutures: boolean;
      enableWithdrawals: boolean;
      enableInternalTransfer: boolean;
      permitsUniversalTransfer: boolean;
      enableSpotAndMarginTrading: boolean;
      enableMargin: boolean;
      accountCanTrade: boolean;
      accountCanWithdraw: boolean;
      restrictionsAvailable: boolean;
    };
    error?: string;
  }> {
    try {
      await this.syncServerTime();
      const [account, restrictions, egressIp, positionMode] = await Promise.all([
        this.requestSigned<{
          canTrade: boolean;
          canWithdraw: boolean;
          feeTier: number;
          totalWalletBalance: string;
          availableBalance: string;
        }>('GET', '/fapi/v2/account'),
        this.getApiKeyRestrictions(),
        this.getServerEgressIp(),
        this.syncPositionMode(),
      ]);

      const isTestnet = this.baseUrl.includes('testnet');
      // IMPORTANT: /fapi/v2/account `canWithdraw` reflects Futures *account* withdrawal standing
      // (true on nearly all unlocked Binance accounts), NOT the API key's `enableWithdrawals` flag!
      // API key withdrawal permission comes strictly from /sapi/v1/account/apiRestrictions `enableWithdrawals`.
      const apiWithdrawalsEnabled = restrictions.available ? restrictions.enableWithdrawals === true : false;
      const apiReadingEnabled = restrictions.available ? restrictions.enableReading !== false : isTestnet;
      const apiFuturesEnabled = restrictions.available
        ? restrictions.enableFutures === true
        : Boolean(account.canTrade);
      const accountFuturesTradingEnabled = Boolean(account.canTrade);
      const canTrade = accountFuturesTradingEnabled && apiFuturesEnabled;

      const permissions = {
        enableReading: apiReadingEnabled,
        enableFutures: apiFuturesEnabled,
        enableWithdrawals: apiWithdrawalsEnabled,
        enableInternalTransfer: Boolean(restrictions.enableInternalTransfer),
        permitsUniversalTransfer: Boolean(restrictions.permitsUniversalTransfer),
        enableSpotAndMarginTrading: Boolean(restrictions.enableSpotAndMarginTrading),
        enableMargin: Boolean(restrictions.enableMargin),
        accountCanTrade: accountFuturesTradingEnabled,
        accountCanWithdraw: Boolean(account.canWithdraw),
        restrictionsAvailable: restrictions.available,
      };

      if (apiWithdrawalsEnabled) {
        return {
          valid: true,
          canTrade,
          canWithdraw: true,
          ipRestricted: restrictions.ipRestrict,
          serverEgressIp: egressIp,
          feeTier: account.feeTier,
          totalWalletBalance: Number(account.totalWalletBalance),
          availableBalance: Number(account.availableBalance),
          failedPermission: 'enableWithdrawals',
          permissions,
          error:
            'تم رفض المفتاح أمنياً: صلاحية السحب (enableWithdrawals) مفعّلة على مفتاح API! يرجى تعطيل صلاحية السحب وإبقاء القراءة وFutures فقط.',
        };
      }

      if (!isTestnet && !restrictions.available) {
        return {
          valid: false,
          canTrade: false,
          canWithdraw: false,
          ipRestricted: restrictions.ipRestrict,
          serverEgressIp: egressIp,
          feeTier: account.feeTier,
          totalWalletBalance: Number(account.totalWalletBalance),
          availableBalance: Number(account.availableBalance),
          failedPermission: 'apiRestrictions',
          permissions,
          error: `تعذر التحقق من صلاحيات مفتاح API عبر /sapi/v1/account/apiRestrictions (${restrictions.error ?? 'غير متاح'}). تأكد من تفعيل صلاحية القراءة (Enable Reading) وأن عنوان IP مسموح به.`,
        };
      }

      if (!apiReadingEnabled) {
        return {
          valid: false,
          canTrade: false,
          canWithdraw: false,
          ipRestricted: restrictions.ipRestrict,
          serverEgressIp: egressIp,
          feeTier: account.feeTier,
          totalWalletBalance: Number(account.totalWalletBalance),
          availableBalance: Number(account.availableBalance),
          failedPermission: 'enableReading',
          permissions,
          error: 'فشل التحقق من صلاحيات مفتاح API: صلاحية القراءة (enableReading) غير مفعّلة.',
        };
      }

      if (!apiFuturesEnabled) {
        return {
          valid: true,
          canTrade: false,
          canWithdraw: false,
          ipRestricted: restrictions.ipRestrict,
          serverEgressIp: egressIp,
          feeTier: account.feeTier,
          totalWalletBalance: Number(account.totalWalletBalance),
          availableBalance: Number(account.availableBalance),
          failedPermission: 'enableFutures',
          permissions,
          error: 'فشل التحقق من صلاحيات مفتاح API: صلاحية العقود الآجلة (enableFutures) غير مفعّلة على المفتاح.',
        };
      }

      if (!accountFuturesTradingEnabled) {
        return {
          valid: true,
          canTrade: false,
          canWithdraw: false,
          ipRestricted: restrictions.ipRestrict,
          serverEgressIp: egressIp,
          feeTier: account.feeTier,
          totalWalletBalance: Number(account.totalWalletBalance),
          availableBalance: Number(account.availableBalance),
          failedPermission: 'account.canTrade',
          permissions,
          error: 'فشل التحقق: التداول على حساب العقود الآجلة (account.canTrade) معطّل في حساب Binance.',
        };
      }

      const caps: ExchangeCapabilities = {
        exchangeId: 'binance',
        restMarketReady: true,
        accountReadReady: apiReadingEnabled,
        futuresTradingVerified: canTrade,
        executionSupported: canTrade && !apiWithdrawalsEnabled,
        withdrawDisabled: !apiWithdrawalsEnabled,
        positionMode,
        supportedOrderTypes: ['MARKET', 'LIMIT', 'STOP_MARKET', 'TAKE_PROFIT_MARKET'],
        supportsAttachSlTp: false,
        supportsStandaloneStopOrders: true,
        feeRatesAvailable: true,
        probedAt: Date.now(),
      };
      this.lastCapabilities = caps;

      return {
        valid: true,
        canTrade: true,
        canWithdraw: false,
        ipRestricted: restrictions.ipRestrict,
        serverEgressIp: egressIp,
        feeTier: account.feeTier,
        totalWalletBalance: Number(account.totalWalletBalance),
        availableBalance: Number(account.availableBalance),
        permissions,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown Binance verification failure';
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

  public getCapabilities(): ExchangeCapabilities | null {
    return this.lastCapabilities;
  }

  public async probeCapabilities(): Promise<ExchangeCapabilities> {
    if (!this.hasCredentials()) {
      const caps: ExchangeCapabilities = {
        exchangeId: 'binance',
        restMarketReady: true,
        accountReadReady: false,
        futuresTradingVerified: false,
        executionSupported: false,
        withdrawDisabled: true,
        positionMode: 'ONE_WAY',
        supportedOrderTypes: ['MARKET', 'LIMIT', 'STOP_MARKET', 'TAKE_PROFIT_MARKET'],
        supportsAttachSlTp: false,
        supportsStandaloneStopOrders: true,
        feeRatesAvailable: false,
        diagnosticNote: 'Public scanner mode (credentials not configured)',
        probedAt: Date.now(),
      };
      this.lastCapabilities = caps;
      return caps;
    }
    const verify = await this.verifyCredentialsAndPermissions();
    if (this.lastCapabilities) return this.lastCapabilities;
    const caps: ExchangeCapabilities = {
      exchangeId: 'binance',
      restMarketReady: verify.valid,
      accountReadReady: verify.valid,
      futuresTradingVerified: verify.canTrade,
      executionSupported: verify.valid && verify.canTrade && !verify.canWithdraw,
      withdrawDisabled: !verify.canWithdraw,
      positionMode: 'ONE_WAY',
      supportedOrderTypes: ['MARKET', 'LIMIT', 'STOP_MARKET', 'TAKE_PROFIT_MARKET'],
      supportsAttachSlTp: false,
      supportsStandaloneStopOrders: true,
      feeRatesAvailable: verify.valid,
      diagnosticNote: verify.error,
      probedAt: Date.now(),
    };
    this.lastCapabilities = caps;
    return caps;
  }

  public async getAccountSnapshot(): Promise<AccountSnapshot> {
    const raw = await this.requestSigned<{
      canTrade: boolean;
      canWithdraw: boolean;
      feeTier: number;
      totalWalletBalance: string;
      availableBalance: string;
      totalUnrealizedProfit: string;
      totalMarginBalance: string;
      totalMaintMargin: string;
      totalInitialMargin: string;
    }>('GET', '/fapi/v2/account');

    let restrictions =
      this.cachedRestrictions && Date.now() - this.cachedRestrictions.fetchedAt < 5 * 60_000
        ? this.cachedRestrictions.data
        : null;
    if (!restrictions) {
      restrictions = await this.getApiKeyRestrictions();
    }

    // Use API key restrictions for `canWithdraw` and `enableFutures` (NOT Futures account `raw.canWithdraw`!).
    const apiWithdrawEnabled = restrictions.available ? restrictions.enableWithdrawals === true : false;
    const apiFuturesAllowed = restrictions.available ? restrictions.enableFutures !== false : true;

    return {
      exchangeId: 'binance',
      connected: true,
      canTrade: Boolean(raw.canTrade && apiFuturesAllowed),
      canWithdraw: apiWithdrawEnabled,
      feeTier: raw.feeTier,
      totalWalletBalance: Number(raw.totalWalletBalance),
      availableBalance: Number(raw.availableBalance),
      totalUnrealizedProfit: Number(raw.totalUnrealizedProfit),
      totalMarginBalance: Number(raw.totalMarginBalance),
      totalMaintMargin: Number(raw.totalMaintMargin),
      totalInitialMargin: Number(raw.totalInitialMargin),
      sessionRealizedPnl: 0,
      cumulativeRealizedPnl: 0,
      lastSyncedAt: Date.now(),
    };
  }

  public async getPositionRisk(symbol?: string): Promise<OpenPositionState[]> {
    const raw = await this.requestSigned<
      Array<{
        symbol: string;
        positionAmt: string;
        entryPrice: string;
        markPrice: string;
        unRealizedProfit: string;
        liquidationPrice: string;
        leverage: string;
        marginType: string;
        isolatedMargin: string;
        positionSide: 'BOTH' | 'LONG' | 'SHORT';
        notional: string;
      }>
    >('GET', '/fapi/v2/positionRisk', symbol ? { symbol } : {});

    return raw
      .filter((p) => Math.abs(Number(p.positionAmt)) > 0)
      .map((p) => {
        const amt = Number(p.positionAmt);
        const leverage = Number(p.leverage);
        const notional = Math.abs(Number(p.notional));
        return {
          exchangeId: 'binance',
          symbol: p.symbol,
          direction: amt >= 0 ? 'LONG' : 'SHORT',
          positionSide: p.positionSide,
          contractSize: 1,
          quantity: Math.abs(amt),
          entryPrice: Number(p.entryPrice),
          markPrice: Number(p.markPrice),
          liquidationPrice: Number(p.liquidationPrice),
          leverage,
          marginType: p.marginType.toUpperCase() === 'ISOLATED' ? 'ISOLATED' : 'CROSSED',
          initialMargin: leverage > 0 ? notional / leverage : 0,
          unrealizedPnl: Number(p.unRealizedProfit),
        };
      });
  }

  public async getLeverageBrackets(symbol?: string): Promise<Map<string, LeverageBracket[]>> {
    const raw = await this.requestSigned<
      Array<{ symbol: string; brackets: LeverageBracket[] }> | { symbol: string; brackets: LeverageBracket[] }
    >('GET', '/fapi/v1/leverageBracket', symbol ? { symbol } : {});

    const list = Array.isArray(raw) ? raw : [raw];
    const map = new Map<string, LeverageBracket[]>();
    for (const item of list) {
      map.set(item.symbol, item.brackets);
    }
    return map;
  }

  public async getCommissionRate(symbol: string): Promise<{ maker: number; taker: number }> {
    const raw = await this.requestSigned<{
      symbol: string;
      makerCommissionRate: string;
      takerCommissionRate: string;
    }>('GET', '/fapi/v1/commissionRate', { symbol });

    return {
      maker: Number(raw.makerCommissionRate),
      taker: Number(raw.takerCommissionRate),
    };
  }

  public async getIncomeHistory(
    incomeType?: 'REALIZED_PNL' | 'COMMISSION' | 'FUNDING_FEE',
    startTime?: number,
    limit = 100
  ): Promise<
    Array<{
      symbol: string;
      incomeType: string;
      income: number;
      asset: string;
      time: number;
      tranId: number;
    }>
  > {
    const raw = await this.requestSigned<
      Array<{
        symbol: string;
        incomeType: string;
        income: string;
        asset: string;
        time: number;
        tranId: number;
      }>
    >('GET', '/fapi/v1/income', { incomeType, startTime, limit });

    return raw.map((r) => ({
      symbol: r.symbol,
      incomeType: r.incomeType,
      income: Number(r.income),
      asset: r.asset,
      time: r.time,
      tranId: r.tranId,
    }));
  }

  public async getOpenOrders(symbol?: string): Promise<
    Array<{
      orderId: number;
      clientOrderId: string;
      symbol: string;
      side: 'BUY' | 'SELL';
      type: string;
      origQty: number;
      executedQty: number;
      price: number;
      stopPrice: number;
      reduceOnly: boolean;
      status: string;
      time: number;
    }>
  > {
    const raw = await this.requestSigned<
      Array<{
        orderId: number;
        clientOrderId: string;
        symbol: string;
        side: 'BUY' | 'SELL';
        type: string;
        origQty: string;
        executedQty: string;
        price: string;
        stopPrice: string;
        reduceOnly: boolean;
        status: string;
        time: number;
      }>
    >('GET', '/fapi/v1/openOrders', symbol ? { symbol } : {});

    return raw.map((o) => ({
      orderId: o.orderId,
      clientOrderId: o.clientOrderId,
      symbol: o.symbol,
      side: o.side,
      type: o.type,
      origQty: Number(o.origQty),
      executedQty: Number(o.executedQty),
      price: Number(o.price),
      stopPrice: Number(o.stopPrice),
      reduceOnly: o.reduceOnly,
      status: o.status,
      time: o.time,
    }));
  }

  public async getUserTrades(symbol: string, limit = 50, startTime?: number): Promise<
    Array<{
      id: number;
      orderId: number;
      symbol: string;
      side: 'BUY' | 'SELL';
      price: number;
      qty: number;
      quoteQty: number;
      commission: number;
      commissionAsset: string;
      realizedPnl: number;
      maker: boolean;
      time: number;
    }>
  > {
    const raw = await this.requestSigned<
      Array<{
        id: number;
        orderId: number;
        symbol: string;
        side: 'BUY' | 'SELL';
        price: string;
        qty: string;
        quoteQty: string;
        commission: string;
        commissionAsset: string;
        realizedPnl: string;
        maker: boolean;
        time: number;
      }>
    >('GET', '/fapi/v1/userTrades', { symbol, limit, startTime });

    return raw.map((t) => ({
      id: t.id,
      orderId: t.orderId,
      symbol: t.symbol,
      side: t.side,
      price: Number(t.price),
      qty: Number(t.qty),
      quoteQty: Number(t.quoteQty),
      commission: Number(t.commission),
      commissionAsset: t.commissionAsset,
      realizedPnl: Number(t.realizedPnl),
      maker: t.maker,
      time: t.time,
    }));
  }

  public async setMarginType(symbol: string, marginType: 'ISOLATED' | 'CROSSED'): Promise<void> {
    try {
      await this.requestSigned('POST', '/fapi/v1/marginType', { symbol, marginType });
    } catch (err) {
      // -4046: No need to change margin type (already set)
      if (err instanceof BinanceApiError && err.code === -4046) {
        return;
      }
      throw err;
    }
  }

  public async setLeverage(
    symbol: string,
    leverage: number
  ): Promise<{ leverage: number; maxNotionalValue: string }> {
    return this.requestSigned('POST', '/fapi/v1/leverage', { symbol, leverage });
  }

  public async placeOrder(params: {
    symbol: string;
    side: 'BUY' | 'SELL';
    type: 'MARKET' | 'LIMIT' | 'STOP_MARKET' | 'TAKE_PROFIT_MARKET';
    quantity?: string;
    price?: string;
    stopPrice?: string;
    timeInForce?: 'GTC' | 'IOC' | 'FOK' | 'GTX';
    reduceOnly?: boolean;
    closePosition?: boolean;
    workingType?: 'MARK_PRICE' | 'CONTRACT_PRICE';
    newClientOrderId: string;
    direction?: 'LONG' | 'SHORT';
    positionSide?: 'BOTH' | 'LONG' | 'SHORT';
  }): Promise<{
    orderId: number;
    clientOrderId: string;
    symbol: string;
    status: string;
    origQty: string;
    executedQty: string;
    avgPrice: string;
  }> {
    const resolvedPosSide =
      params.positionSide === 'LONG' || params.positionSide === 'SHORT'
        ? params.positionSide
        : this.dualSidePosition === true && params.direction
          ? params.direction
          : undefined;
    const isHedgeMode = resolvedPosSide === 'LONG' || resolvedPosSide === 'SHORT';

    return this.requestSigned('POST', '/fapi/v1/order', {
      symbol: params.symbol,
      side: params.side,
      positionSide: isHedgeMode ? resolvedPosSide : undefined,
      type: params.type,
      // Binance rejects `quantity` when `closePosition=true` and rejects `reduceOnly` in Hedge Mode or with `closePosition=true`.
      quantity: params.closePosition ? undefined : params.quantity,
      price: params.price,
      stopPrice: params.stopPrice,
      timeInForce: params.timeInForce,
      reduceOnly: !isHedgeMode && !params.closePosition && params.reduceOnly ? 'true' : undefined,
      closePosition: params.closePosition ? 'true' : undefined,
      workingType: params.workingType,
      newClientOrderId: params.newClientOrderId,
      newOrderRespType: 'RESULT',
    });
  }

  public async queryOrderByClientId(symbol: string, origClientOrderId: string): Promise<{
    orderId: number;
    clientOrderId: string;
    symbol: string;
    status: string;
    origQty: string;
    executedQty: string;
    avgPrice: string;
  }> {
    return this.requestSigned('GET', '/fapi/v1/order', { symbol, origClientOrderId });
  }

  public async cancelOrder(symbol: string, origClientOrderId: string): Promise<void> {
    await this.requestSigned('DELETE', '/fapi/v1/order', { symbol, origClientOrderId });
  }

  public async cancelAllOpenOrders(symbol: string): Promise<void> {
    await this.requestSigned('DELETE', '/fapi/v1/allOpenOrders', { symbol });
  }

  // ---------------------------------------------------------------------------
  // User Data Stream ListenKey Management
  // ---------------------------------------------------------------------------
  public async createListenKey(): Promise<string> {
    const res = await this.requestSigned<{ listenKey: string }>('POST', '/fapi/v1/listenKey');
    return res.listenKey;
  }

  public async keepaliveListenKey(): Promise<void> {
    await this.requestSigned('PUT', '/fapi/v1/listenKey');
  }

  public async closeListenKey(): Promise<void> {
    await this.requestSigned('DELETE', '/fapi/v1/listenKey');
  }
}
