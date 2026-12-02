import WebSocket from 'ws';
import type { AggTradeEvent, Candle, ExchangeId, Timeframe } from '../types';
import { logEvent } from '../utils/logger';
import type { DiffDepthEvent } from './orderbook';
import type { BinanceFuturesRestClient } from './rest-client';

export interface UserOrderTradeUpdate {
  symbol: string;
  clientOrderId: string;
  orderId: number;
  side: 'BUY' | 'SELL';
  orderType: string;
  orderStatus: string;
  executionType: string;
  lastFilledQty: number;
  cumulativeFilledQty: number;
  lastFilledPrice: number;
  averagePrice: number;
  commission: number;
  commissionAsset: string;
  realizedProfit: number;
  tradeId: number;
  reduceOnly: boolean;
  tradeTime: number;
}

export interface UserAccountUpdate {
  reason: string;
  balances: Array<{ asset: string; walletBalance: number; crossWalletBalance: number }>;
  positions: Array<{
    symbol: string;
    positionAmt: number;
    entryPrice: number;
    unrealizedPnl: number;
    marginType: string;
    positionSide: string;
  }>;
}

export interface StreamHandlers {
  onKline?: (symbol: string, interval: Timeframe, candle: Candle) => void;
  onAggTrade?: (trade: AggTradeEvent) => void;
  onDepth?: (depth: DiffDepthEvent) => void;
  onMarkPrice?: (symbol: string, markPrice: number, fundingRate: number, nextFundingTime: number) => void;
  onUserAccountUpdate?: (update: UserAccountUpdate) => void;
  onUserOrderUpdate?: (update: UserOrderTradeUpdate) => void;
  onUserStreamStateChange?: (connected: boolean) => void;
  onMarketStreamStateChange?: (connected: boolean, isReconnect?: boolean) => void;
}

export interface WebSocketManagerOptions {
  wsFactory?: (url: string) => WebSocket;
  reconnectBaseDelayMs?: number;
}

export class BinanceWebSocketManager {
  public readonly exchangeId: ExchangeId = 'binance';
  private readonly wsBaseUrl: string;
  private readonly wsFactory: (url: string) => WebSocket;
  private readonly reconnectBaseDelayMs: number;
  private marketWs: WebSocket | null = null;
  private userWs: WebSocket | null = null;
  private subscribedStreams = new Set<string>();
  private marketConnected = false;
  private userConnected = false;
  private hasOpenedMarketStreamOnce = false;
  private marketLastMsgAt = 0;
  private userLastMsgAt = 0;
  private listenKey: string | null = null;
  private listenKeyTimer: ReturnType<typeof setInterval> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private marketReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private userReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private marketReconnectAttempts = 0;
  private userReconnectAttempts = 0;
  private shuttingDown = false;

  constructor(
    private readonly restClient: BinanceFuturesRestClient,
    private readonly handlers: StreamHandlers,
    options: WebSocketManagerOptions = {}
  ) {
    this.wsBaseUrl = (process.env.BINANCE_WS_URL ?? 'wss://fstream.binance.com').replace(/\/+$/, '');
    this.wsFactory = options.wsFactory ?? ((url: string) => new WebSocket(url));
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 1000;
  }

  public isMarketConnected(): boolean {
    return this.marketConnected;
  }

  public isUserConnected(): boolean {
    return this.userConnected;
  }

  public getLastMarketMessageAt(): number {
    return this.marketLastMsgAt;
  }

  public getSubscribedCount(): number {
    return this.subscribedStreams.size;
  }

  public startWatchdog(): void {
    if (this.watchdogTimer) return;
    this.watchdogTimer = setInterval(() => {
      if (this.shuttingDown) return;
      const now = Date.now();
      if (this.marketConnected && this.marketLastMsgAt > 0 && now - this.marketLastMsgAt > 20_000) {
        logEvent('WARN', 'binance_ws', 'Market stream silent >20s; forcing reconnect');
        this.marketWs?.terminate();
      }
      if (this.marketWs && this.marketWs.readyState === WebSocket.OPEN) {
        this.marketWs.ping();
      }
      if (this.userWs && this.userWs.readyState === WebSocket.OPEN) {
        this.userWs.ping();
      }
    }, 10_000);
  }

  public async setMarketSubscriptions(symbols: string[]): Promise<void> {
    const desired = new Set<string>();
    for (const sym of symbols) {
      const lower = sym.toLowerCase();
      desired.add(`${lower}@kline_1m`);
      desired.add(`${lower}@kline_5m`);
      desired.add(`${lower}@kline_15m`);
      desired.add(`${lower}@aggTrade`);
      desired.add(`${lower}@depth@100ms`);
      desired.add(`${lower}@markPrice@1s`);
    }

    const toUnsubscribe = Array.from(this.subscribedStreams).filter((s) => !desired.has(s));
    const toSubscribe = Array.from(desired).filter((s) => !this.subscribedStreams.has(s));

    this.subscribedStreams = desired;

    if (!this.marketWs || this.marketWs.readyState !== WebSocket.OPEN) {
      this.connectMarketStream();
      return;
    }

    if (toUnsubscribe.length > 0) {
      this.sendMarketControl('UNSUBSCRIBE', toUnsubscribe);
    }
    if (toSubscribe.length > 0) {
      this.sendMarketControl('SUBSCRIBE', toSubscribe);
    }
  }

  private sendMarketControl(method: 'SUBSCRIBE' | 'UNSUBSCRIBE', params: string[]): void {
    if (!this.marketWs || this.marketWs.readyState !== WebSocket.OPEN) return;
    // Chunk per Binance WebSocket control frame safety (< 200 streams per message)
    for (let i = 0; i < params.length; i += 100) {
      const chunk = params.slice(i, i + 100);
      this.marketWs.send(
        JSON.stringify({
          method,
          params: chunk,
          id: Date.now() + i,
        })
      );
    }
  }

  public connectMarketStream(): void {
    if (this.shuttingDown) return;
    if (this.marketWs && (this.marketWs.readyState === WebSocket.OPEN || this.marketWs.readyState === WebSocket.CONNECTING)) {
      return;
    }

    if (this.marketReconnectTimer) {
      clearTimeout(this.marketReconnectTimer);
      this.marketReconnectTimer = null;
    }

    const initialStreams = Array.from(this.subscribedStreams).slice(0, 150);
    const url =
      initialStreams.length > 0
        ? `${this.wsBaseUrl}/stream?streams=${initialStreams.join('/')}`
        : `${this.wsBaseUrl}/stream`;

    const ws = this.wsFactory(url);
    this.marketWs = ws;

    ws.on('open', () => {
      const isReconnect = this.hasOpenedMarketStreamOnce;
      this.hasOpenedMarketStreamOnce = true;
      this.marketConnected = true;
      this.marketReconnectAttempts = 0;
      this.marketLastMsgAt = Date.now();
      this.handlers.onMarketStreamStateChange?.(true, isReconnect);
      logEvent('INFO', 'binance_ws', isReconnect ? 'Market WebSocket stream reconnected' : 'Market WebSocket stream connected', {
        streams: this.subscribedStreams.size,
        isReconnect,
      });

      const remaining = Array.from(this.subscribedStreams).slice(150);
      if (remaining.length > 0) {
        this.sendMarketControl('SUBSCRIBE', remaining);
      }
    });

    ws.on('message', (raw: WebSocket.RawData) => {
      this.marketLastMsgAt = Date.now();
      try {
        const msg = JSON.parse(raw.toString()) as { stream?: string; data?: Record<string, unknown> };
        if (msg.stream && msg.data) {
          this.dispatchMarketMessage(msg.stream, msg.data);
        }
      } catch {
        // Ignore control ack frames or malformed ping frames
      }
    });

    ws.on('close', () => {
      this.marketConnected = false;
      this.marketWs = null;
      this.handlers.onMarketStreamStateChange?.(false, false);
      if (!this.shuttingDown) {
        const delay = Math.min(30_000, this.reconnectBaseDelayMs * Math.pow(2, this.marketReconnectAttempts++));
        logEvent('WARN', 'binance_ws', `Market WS disconnected; reconnecting in ${delay}ms`);
        this.marketReconnectTimer = setTimeout(() => {
          this.marketReconnectTimer = null;
          this.connectMarketStream();
        }, delay);
      }
    });

    ws.on('error', (err) => {
      logEvent('ERROR', 'binance_ws', 'Market WS error', { error: err.message });
    });
  }

  private dispatchMarketMessage(stream: string, data: Record<string, unknown>): void {
    const eventType = data.e as string | undefined;

    if (eventType === 'kline') {
      const k = data.k as {
        t: number;
        T: number;
        s: string;
        i: Timeframe;
        o: string;
        h: string;
        l: string;
        c: string;
        v: string;
        q: string;
        n: number;
        V: string;
        Q: string;
        x: boolean;
      };
      this.handlers.onKline?.(k.s, k.i, {
        openTime: k.t,
        closeTime: k.T,
        open: Number(k.o),
        high: Number(k.h),
        low: Number(k.l),
        close: Number(k.c),
        volume: Number(k.v),
        quoteVolume: Number(k.q),
        trades: k.n,
        takerBuyBaseVolume: Number(k.V),
        takerBuyQuoteVolume: Number(k.Q),
        isClosed: k.x,
      });
      return;
    }

    if (eventType === 'aggTrade') {
      this.handlers.onAggTrade?.({
        symbol: String(data.s),
        aggTradeId: Number(data.a),
        price: Number(data.p),
        quantity: Number(data.q),
        notional: Number(data.p) * Number(data.q),
        timestamp: Number(data.T),
        isBuyerMaker: Boolean(data.m),
      });
      return;
    }

    if (eventType === 'depthUpdate') {
      this.handlers.onDepth?.({
        symbol: String(data.s),
        eventTime: Number(data.E),
        transactionTime: Number(data.T),
        firstUpdateId: Number(data.U),
        finalUpdateId: Number(data.u),
        prevFinalUpdateId: Number(data.pu),
        bids: data.b as [string, string][],
        asks: data.a as [string, string][],
      });
      return;
    }

    if (eventType === 'markPriceUpdate' || stream.includes('@markPrice')) {
      this.handlers.onMarkPrice?.(
        String(data.s),
        Number(data.p),
        Number(data.r),
        Number(data.T)
      );
    }
  }

  public async connectUserDataStream(): Promise<void> {
    if (this.shuttingDown || !this.restClient.hasCredentials()) return;
    if (this.userWs) {
      const oldWs = this.userWs;
      this.userWs = null;
      this.userConnected = false;
      oldWs.removeAllListeners();
      oldWs.terminate();
    }
    if (this.listenKeyTimer) {
      clearInterval(this.listenKeyTimer);
      this.listenKeyTimer = null;
    }
    try {
      this.listenKey = await this.restClient.createListenKey();
      const ws = this.wsFactory(`${this.wsBaseUrl}/ws/${this.listenKey}`);
      this.userWs = ws;

      ws.on('open', () => {
        this.userConnected = true;
        this.userReconnectAttempts = 0;
        this.userLastMsgAt = Date.now();
        this.handlers.onUserStreamStateChange?.(true);
        logEvent('INFO', 'binance_user_ws', 'User Data Stream connected');
      });

      ws.on('message', (raw: WebSocket.RawData) => {
        this.userLastMsgAt = Date.now();
        try {
          const data = JSON.parse(raw.toString()) as Record<string, unknown>;
          const ev = String(data.e ?? '');
          if (ev === 'listenKeyExpired') {
            logEvent('WARN', 'binance_user_ws', 'ListenKey expired; renewing User Data Stream');
            ws.close();
          } else if (ev === 'ACCOUNT_UPDATE') {
            this.parseAccountUpdate(data);
          } else if (ev === 'ORDER_TRADE_UPDATE') {
            this.parseOrderTradeUpdate(data);
          }
        } catch (err) {
          logEvent('ERROR', 'binance_user_ws', 'Failed to parse User Data Stream message', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });

      ws.on('close', () => {
        this.userConnected = false;
        this.userWs = null;
        this.handlers.onUserStreamStateChange?.(false);
        if (this.listenKeyTimer) {
          clearInterval(this.listenKeyTimer);
          this.listenKeyTimer = null;
        }
        if (!this.shuttingDown) {
          const delay = Math.min(30_000, 1500 * Math.pow(2, this.userReconnectAttempts++));
          this.userReconnectTimer = setTimeout(() => {
            this.userReconnectTimer = null;
            void this.connectUserDataStream();
          }, delay);
        }
      });

      ws.on('error', (err) => {
        logEvent('ERROR', 'binance_user_ws', 'User Data Stream error', { error: err.message });
      });

      if (this.listenKeyTimer) clearInterval(this.listenKeyTimer);
      this.listenKeyTimer = setInterval(async () => {
        try {
          await this.restClient.keepaliveListenKey();
        } catch (err) {
          logEvent('WARN', 'binance_user_ws', 'ListenKey keepalive failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }, 25 * 60 * 1000);
    } catch (err) {
      logEvent('ERROR', 'binance_user_ws', 'Unable to start User Data Stream', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private parseAccountUpdate(data: Record<string, unknown>): void {
    const a = data.a as {
      m: string;
      B: Array<{ a: string; wb: string; cw: string }>;
      P: Array<{ s: string; pa: string; ep: string; up: string; mt: string; ps: string }>;
    };
    if (!a) return;

    this.handlers.onUserAccountUpdate?.({
      reason: a.m,
      balances: (a.B ?? []).map((b) => ({
        asset: b.a,
        walletBalance: Number(b.wb),
        crossWalletBalance: Number(b.cw),
      })),
      positions: (a.P ?? []).map((p) => ({
        symbol: p.s,
        positionAmt: Number(p.pa),
        entryPrice: Number(p.ep),
        unrealizedPnl: Number(p.up),
        marginType: p.mt,
        positionSide: p.ps,
      })),
    });
  }

  private parseOrderTradeUpdate(data: Record<string, unknown>): void {
    const o = data.o as Record<string, unknown>;
    if (!o) return;
    this.handlers.onUserOrderUpdate?.({
      symbol: String(o.s),
      clientOrderId: String(o.c),
      orderId: Number(o.i),
      side: String(o.S) as 'BUY' | 'SELL',
      orderType: String(o.o),
      orderStatus: String(o.X),
      executionType: String(o.x),
      lastFilledQty: Number(o.l),
      cumulativeFilledQty: Number(o.z),
      lastFilledPrice: Number(o.L),
      averagePrice: Number(o.ap),
      commission: Number(o.n ?? 0),
      commissionAsset: String(o.N ?? 'USDT'),
      realizedProfit: Number(o.rp ?? 0),
      tradeId: Number(o.t ?? 0),
      reduceOnly: Boolean(o.R),
      tradeTime: Number(o.T),
    });
  }

  public async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    if (this.listenKeyTimer) clearInterval(this.listenKeyTimer);
    if (this.marketReconnectTimer) clearTimeout(this.marketReconnectTimer);
    if (this.userReconnectTimer) clearTimeout(this.userReconnectTimer);

    this.marketWs?.close();
    this.userWs?.close();

    if (this.listenKey && this.restClient.hasCredentials()) {
      try {
        await this.restClient.closeListenKey();
      } catch {
        // Ignore on shutdown
      }
    }
  }
}
