import WebSocket from 'ws';
import type { StreamHandlers, WebSocketManagerOptions } from '../binance/ws-manager';
import type { ExchangeWsManager } from '../exchange/types';
import type { ExchangeId } from '../types';
import { logEvent } from '../utils/logger';
import { fromMexcKlineInterval, normalizeMexcSymbol } from './filters';
import type { MexcFuturesRestClient } from './rest-client';

interface MexcSubItem {
  method: string;
  param: Record<string, unknown>;
  key: string;
}

const MAX_MEXC_SUBS_PER_SOCKET = 30;
const CHANNELS_PER_SYMBOL = 5; // kline Min1, kline Min5, depth, deal, ticker -> max 6 symbols per socket

export class MexcWebSocketManager implements ExchangeWsManager {
  public readonly exchangeId: ExchangeId = 'mexc';
  private readonly wsUrl: string;
  private readonly wsFactory: (url: string) => WebSocket;
  private readonly reconnectBaseDelayMs: number;

  private marketSockets: WebSocket[] = [];
  private socketConnectedFlags: boolean[] = [];
  private desiredSymbols: string[] = [];
  private subscribedCount = 0;

  private userWs: WebSocket | null = null;
  private marketConnected = false;
  private userConnected = false;
  private hasOpenedMarketOnce = false;
  private marketLastMsgAt = 0;
  private userLastMsgAt = 0;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private marketReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private userReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private marketReconnectAttempts = 0;
  private userReconnectAttempts = 0;
  private shuttingDown = false;

  constructor(
    private readonly restClient: MexcFuturesRestClient,
    private readonly handlers: StreamHandlers,
    options: WebSocketManagerOptions = {}
  ) {
    this.wsUrl = (process.env.MEXC_WS_URL ?? 'wss://contract.mexc.com/edge').replace(/\/+$/, '');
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
    return this.subscribedCount;
  }

  public startWatchdog(): void {
    if (!this.pingTimer) {
      this.pingTimer = setInterval(() => {
        if (this.shuttingDown) return;
        for (const ws of this.marketSockets) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ method: 'ping' }));
          }
        }
        if (this.userWs && this.userWs.readyState === WebSocket.OPEN) {
          this.userWs.send(JSON.stringify({ method: 'ping' }));
        }
      }, 15_000);
    }

    if (!this.watchdogTimer) {
      this.watchdogTimer = setInterval(() => {
        if (this.shuttingDown) return;
        const now = Date.now();
        if (this.marketConnected && this.marketLastMsgAt > 0 && now - this.marketLastMsgAt > 25_000) {
          logEvent('WARN', 'mexc_ws', 'Market stream silent >25s; resetting sockets');
          for (const ws of this.marketSockets) ws.terminate();
        }
      }, 10_000);
    }
  }

  private buildSubsForSymbols(symbols: string[]): MexcSubItem[] {
    const subs: MexcSubItem[] = [];
    for (const sym of symbols) {
      const mexcSym = normalizeMexcSymbol(sym);
      subs.push(
        { method: 'sub.kline', param: { symbol: mexcSym, interval: 'Min1' }, key: `${mexcSym}:kline:Min1` },
        { method: 'sub.kline', param: { symbol: mexcSym, interval: 'Min5' }, key: `${mexcSym}:kline:Min5` },
        { method: 'sub.depth', param: { symbol: mexcSym }, key: `${mexcSym}:depth` },
        { method: 'sub.deal', param: { symbol: mexcSym }, key: `${mexcSym}:deal` },
        { method: 'sub.ticker', param: { symbol: mexcSym }, key: `${mexcSym}:ticker` }
      );
    }
    return subs;
  }

  public async setMarketSubscriptions(symbols: string[]): Promise<void> {
    const normalized = Array.from(new Set(symbols.map((s) => normalizeMexcSymbol(s)))).slice(0, 12);
    const same =
      normalized.length === this.desiredSymbols.length &&
      normalized.every((s, idx) => s === this.desiredSymbols[idx]);

    this.desiredSymbols = normalized;
    this.subscribedCount = normalized.length * CHANNELS_PER_SYMBOL;

    if (same && this.marketSockets.length > 0 && this.marketConnected) {
      return;
    }
    this.connectMarketStream();
  }

  private closeMarketSockets(): void {
    for (const ws of this.marketSockets) {
      ws.removeAllListeners();
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    }
    this.marketSockets = [];
    this.socketConnectedFlags = [];
  }

  public connectMarketStream(): void {
    if (this.shuttingDown) return;
    if (this.marketReconnectTimer) {
      clearTimeout(this.marketReconnectTimer);
      this.marketReconnectTimer = null;
    }

    this.closeMarketSockets();

    const allSubs = this.buildSubsForSymbols(this.desiredSymbols);
    const chunks: MexcSubItem[][] = [];
    for (let i = 0; i < allSubs.length; i += MAX_MEXC_SUBS_PER_SOCKET) {
      chunks.push(allSubs.slice(i, i + MAX_MEXC_SUBS_PER_SOCKET));
    }
    if (chunks.length === 0) {
      chunks.push([]);
    }

    this.socketConnectedFlags = chunks.map(() => false);

    chunks.forEach((subChunk, socketIdx) => {
      const ws = this.wsFactory(this.wsUrl);
      this.marketSockets.push(ws);

      ws.on('open', () => {
        this.socketConnectedFlags[socketIdx] = true;
        const allReady = this.socketConnectedFlags.some(Boolean);
        const isReconnect = this.hasOpenedMarketOnce;
        this.hasOpenedMarketOnce = true;
        this.marketConnected = allReady;
        this.marketReconnectAttempts = 0;
        this.marketLastMsgAt = Date.now();

        for (const sub of subChunk) {
          ws.send(JSON.stringify({ method: sub.method, param: sub.param }));
        }

        if (socketIdx === 0) {
          this.handlers.onMarketStreamStateChange?.(true, isReconnect);
        }
        logEvent('INFO', 'mexc_ws', `MEXC market WebSocket shard #${socketIdx} connected`, {
          subscriptions: subChunk.length,
          isReconnect,
        });
      });

      ws.on('message', (raw: WebSocket.RawData) => {
        this.marketLastMsgAt = Date.now();
        try {
          const msg = JSON.parse(raw.toString()) as {
            channel?: string;
            symbol?: string;
            data?: unknown;
            ts?: number;
          };
          if (msg.channel && msg.data !== undefined) {
            this.dispatchMarketMessage(msg.channel, msg.symbol, msg.data, msg.ts);
          }
        } catch {
          // ignore malformed/pong frames
        }
      });

      ws.on('close', () => {
        this.socketConnectedFlags[socketIdx] = false;
        const anyConnected = this.socketConnectedFlags.some(Boolean);
        if (!anyConnected) {
          this.marketConnected = false;
          this.handlers.onMarketStreamStateChange?.(false, false);
        }
        if (!this.shuttingDown && socketIdx === 0 && !this.marketReconnectTimer) {
          const delay = Math.min(30_000, this.reconnectBaseDelayMs * Math.pow(2, this.marketReconnectAttempts++));
          logEvent('WARN', 'mexc_ws', `MEXC market WS disconnected; reconnecting in ${delay}ms`);
          this.marketReconnectTimer = setTimeout(() => {
            this.marketReconnectTimer = null;
            this.connectMarketStream();
          }, delay);
        }
      });

      ws.on('error', (err) => {
        logEvent('ERROR', 'mexc_ws', 'Market WS error', { socketIdx, error: err.message });
      });
    });
  }

  private dispatchMarketMessage(channel: string, symbolRaw: string | undefined, data: unknown, ts?: number): void {
    const symbol = symbolRaw ?? String((data as Record<string, unknown>)?.symbol ?? '');
    if (!symbol) return;

    if (channel === 'push.kline') {
      const k = data as {
        t: number;
        o: number;
        c: number;
        h: number;
        l: number;
        q: number; // vol contracts
        a: number; // quote amount
        interval?: string;
      };
      const intervalStr = String(k.interval ?? 'Min1');
      const tf = fromMexcKlineInterval(intervalStr);
      const secWidth = tf === '1m' ? 60 : tf === '5m' ? 300 : tf === '15m' ? 900 : 3600;
      const openMs = k.t > 1_000_000_000_000 ? k.t : k.t * 1000;
      const closeMs = openMs + secWidth * 1000 - 1;
      const open = Number(k.o);
      const close = Number(k.c);
      const high = Number(k.h);
      const low = Number(k.l);
      const vol = Number(k.q);
      const quoteVol = Number(k.a ?? vol * close);
      const range = Math.max(1e-9, high - low);
      const bullShare = Math.min(0.85, Math.max(0.15, 0.5 + ((close - open) / range) * 0.35));

      this.handlers.onKline?.(symbol, tf, {
        openTime: openMs,
        closeTime: closeMs,
        open,
        high,
        low,
        close,
        volume: vol,
        quoteVolume: quoteVol,
        trades: 0,
        takerBuyBaseVolume: vol * bullShare,
        takerBuyQuoteVolume: quoteVol * bullShare,
        isClosed: (ts ?? Date.now()) >= closeMs,
      });
      return;
    }

    if (channel === 'push.deal') {
      const deals = Array.isArray(data) ? data : [data];
      for (const d of deals as Array<{ p: number; v: number; T: number; t: number }>) {
        const price = Number(d.p);
        const qty = Number(d.v);
        if (!Number.isFinite(price) || price <= 0) continue;
        this.handlers.onAggTrade?.({
          symbol,
          aggTradeId: Number(d.t ?? Date.now()),
          price,
          quantity: qty,
          notional: price * qty,
          timestamp: Number(d.t ?? Date.now()),
          isBuyerMaker: d.T === 2, // 1=buy, 2=sell
        });
      }
      return;
    }

    if (channel === 'push.depth' || channel === 'push.depth.full') {
      const d = data as {
        version?: number;
        bids?: Array<[number | string, number | string, number?]>;
        asks?: Array<[number | string, number | string, number?]>;
      };
      const ver = Number(d.version ?? ts ?? Date.now());
      this.handlers.onDepth?.({
        symbol,
        eventTime: ts ?? Date.now(),
        transactionTime: ts ?? Date.now(),
        firstUpdateId: ver,
        finalUpdateId: ver,
        prevFinalUpdateId: Math.max(0, ver - 1),
        bids: (d.bids ?? []).map((b) => [String(b[0]), String(b[1])]),
        asks: (d.asks ?? []).map((a) => [String(a[0]), String(a[1])]),
        isFullSnapshot: channel === 'push.depth.full',
      });
      return;
    }

    if (channel === 'push.ticker') {
      const t = data as {
        fairPrice?: number;
        lastPrice?: number;
        fundingRate?: number;
        timestamp?: number;
      };
      const mark = Number(t.fairPrice || t.lastPrice || 0);
      if (mark > 0) {
        const next8h = Math.ceil(Date.now() / (8 * 3600_000)) * (8 * 3600_000);
        this.handlers.onMarkPrice?.(symbol, mark, Number(t.fundingRate ?? 0), next8h);
      }
    }
  }

  public async connectUserDataStream(): Promise<void> {
    if (this.shuttingDown || !this.restClient.hasCredentials()) return;
    if (this.userWs) {
      const old = this.userWs;
      this.userWs = null;
      this.userConnected = false;
      old.removeAllListeners();
      old.terminate();
    }

    try {
      const ws = this.wsFactory(this.wsUrl);
      this.userWs = ws;

      ws.on('open', () => {
        const param = this.restClient.buildPrivateWsLoginPayload();
        ws.send(
          JSON.stringify({
            method: 'login',
            param,
          })
        );
      });

      ws.on('message', (raw: WebSocket.RawData) => {
        this.userLastMsgAt = Date.now();
        try {
          const msg = JSON.parse(raw.toString()) as { channel?: string; data?: unknown; ts?: number };
          if (msg.channel === 'rs.login' && msg.data === 'success') {
            this.userConnected = true;
            this.userReconnectAttempts = 0;
            this.handlers.onUserStreamStateChange?.(true);
            logEvent('INFO', 'mexc_user_ws', 'MEXC private WebSocket authenticated');
            return;
          }
          if (msg.channel === 'push.personal.asset') {
            const a = msg.data as { currency?: string; equity?: number; availableBalance?: number };
            if (a?.currency) {
              this.handlers.onUserAccountUpdate?.({
                reason: 'ASSET_UPDATE',
                balances: [
                  {
                    asset: a.currency,
                    walletBalance: Number(a.equity ?? 0),
                    crossWalletBalance: Number(a.availableBalance ?? 0),
                  },
                ],
                positions: [],
              });
            }
          } else if (msg.channel === 'push.personal.order') {
            const o = msg.data as {
              symbol?: string;
              externalOid?: string;
              orderId?: number | string;
              side?: number;
              orderType?: number;
              state?: number;
              dealVol?: number;
              dealAvgPrice?: number;
              price?: number;
              fee?: number;
              feeCurrency?: string;
              profit?: number;
              updateTime?: number;
            };
            if (!o?.symbol) return;
            const isClose = o.side === 2 || o.side === 4;
            const isBuy = o.side === 1 || o.side === 2;
            const status =
              o.state === 3
                ? 'FILLED'
                : o.state === 2
                  ? Number(o.dealVol) > 0
                    ? 'PARTIALLY_FILLED'
                    : 'NEW'
                  : o.state === 4
                    ? 'CANCELED'
                    : 'NEW';

            this.handlers.onUserOrderUpdate?.({
              symbol: o.symbol,
              clientOrderId: o.externalOid ?? String(o.orderId ?? ''),
              orderId: Number(o.orderId ?? 0),
              side: isBuy ? 'BUY' : 'SELL',
              orderType: o.orderType === 5 ? 'MARKET' : 'LIMIT',
              orderStatus: status,
              executionType: status === 'FILLED' || status === 'PARTIALLY_FILLED' ? 'TRADE' : 'NEW',
              lastFilledQty: Number(o.dealVol ?? 0),
              cumulativeFilledQty: Number(o.dealVol ?? 0),
              lastFilledPrice: Number(o.dealAvgPrice || o.price || 0),
              averagePrice: Number(o.dealAvgPrice || o.price || 0),
              commission: Math.abs(Number(o.fee ?? 0)),
              commissionAsset: o.feeCurrency ?? 'USDT',
              realizedProfit: Number(o.profit ?? 0),
              tradeId: Number(o.orderId ?? 0),
              reduceOnly: isClose,
              tradeTime: Number(o.updateTime ?? msg.ts ?? Date.now()),
            });
          }
        } catch {
          // ignore
        }
      });

      ws.on('close', () => {
        this.userConnected = false;
        this.userWs = null;
        this.handlers.onUserStreamStateChange?.(false);
        if (!this.shuttingDown && !this.userReconnectTimer) {
          const delay = Math.min(30_000, 1500 * Math.pow(2, this.userReconnectAttempts++));
          this.userReconnectTimer = setTimeout(() => {
            this.userReconnectTimer = null;
            void this.connectUserDataStream();
          }, delay);
        }
      });

      ws.on('error', (err) => {
        logEvent('ERROR', 'mexc_user_ws', 'MEXC private WS error', { error: err.message });
      });
    } catch (err) {
      logEvent('ERROR', 'mexc_user_ws', 'Unable to start MEXC private WebSocket', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  public async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.marketReconnectTimer) clearTimeout(this.marketReconnectTimer);
    if (this.userReconnectTimer) clearTimeout(this.userReconnectTimer);

    this.closeMarketSockets();
    this.userWs?.close();
  }
}
