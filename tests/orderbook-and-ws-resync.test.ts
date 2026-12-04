import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { SynchronizedOrderBook, type DiffDepthEvent } from '@/engine/binance/orderbook';
import type { BinanceFuturesRestClient } from '@/engine/binance/rest-client';
import { BinanceWebSocketManager } from '@/engine/binance/ws-manager';
import { NizarQuantEngine } from '@/engine/index';
import { GradientBoostedClassifier } from '@/engine/ml/gbdt';
import type { Candle, ContractSpec } from '@/engine/types';

class MockSocket extends EventEmitter {
  public readyState: number = WebSocket.CONNECTING;
  public sent: string[] = [];

  public send(data: string): void {
    this.sent.push(data);
  }

  public ping(): void {}

  public close(): void {
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }

  public terminate(): void {
    this.close();
  }

  public simulateOpen(): void {
    this.readyState = WebSocket.OPEN;
    this.emit('open');
  }
}

function makeDepthEvent(
  symbol: string,
  U: number,
  u: number,
  pu: number,
  bidPrice = '100',
  bidQty = '5',
  askPrice = '101',
  askQty = '5'
): DiffDepthEvent {
  return {
    symbol,
    eventTime: Date.now(),
    transactionTime: Date.now(),
    firstUpdateId: U,
    finalUpdateId: u,
    prevFinalUpdateId: pu,
    bids: [[bidPrice, bidQty]],
    asks: [[askPrice, askQty]],
  };
}

function makeSpec(symbol = 'BTCUSDT'): ContractSpec {
  return {
    symbol,
    baseAsset: symbol.replace('USDT', ''),
    quoteAsset: 'USDT',
    contractType: 'PERPETUAL',
    status: 'TRADING',
    pricePrecision: 2,
    quantityPrecision: 3,
    tickSize: 0.1,
    tickSizeStr: '0.1',
    stepSize: 0.001,
    stepSizeStr: '0.001',
    minQty: 0.001,
    maxQty: 10000,
    marketStepSize: 0.001,
    marketMinQty: 0.001,
    minNotional: 5,
    makerCommissionRate: 0.0002,
    takerCommissionRate: 0.0005,
    leverageBrackets: [
      { bracket: 1, initialLeverage: 20, notionalCap: 50000, notionalFloor: 0, maintMarginRatio: 0.005, cum: 0 },
    ],
    maxLeverage: 20,
    fundingRate: 0.0001,
    nextFundingTime: Date.now() + 3_600_000,
    updatedAt: Date.now(),
  };
}

function makeCandles(n: number, stepMs: number): Candle[] {
  const base = 1_700_000_000_000;
  return Array.from({ length: n }, (_, i) => ({
    openTime: base + i * stepMs,
    closeTime: base + (i + 1) * stepMs - 1,
    open: 100 + i * 0.01,
    high: 100.2 + i * 0.01,
    low: 99.9 + i * 0.01,
    close: 100.1 + i * 0.01,
    volume: 1000,
    quoteVolume: 100_000,
    trades: 50,
    takerBuyBaseVolume: 550,
    takerBuyQuoteVolume: 55_000,
    isClosed: true,
  }));
}

describe('Phase 5: Order Book Synchronization & WebSocket Resync', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('1. Initial snapshot + buffered U <= lastUpdateId <= u diff depth sync completes cleanly', async () => {
    let releaseDepth!: () => void;
    const depthGate = new Promise<void>((res) => {
      releaseDepth = res;
    });

    const mockRest = {
      getDepth: vi.fn(async () => {
        await depthGate;
        return {
          lastUpdateId: 100,
          bids: [{ price: 99.5, qty: 10 }],
          asks: [{ price: 100.5, qty: 10 }],
        };
      }),
    } as unknown as BinanceFuturesRestClient;

    const ob = new SynchronizedOrderBook('BTCUSDT', mockRest);
    // Start buffering events while resync() awaits REST depth snapshot
    ob.handleDepthEvent(makeDepthEvent('BTCUSDT', 95, 99, 94, '99.0', '2', '101.0', '2')); // stale (< 100)
    ob.handleDepthEvent(makeDepthEvent('BTCUSDT', 99, 102, 98, '99.8', '4', '100.2', '6')); // bridges 100!
    ob.handleDepthEvent(makeDepthEvent('BTCUSDT', 103, 105, 102, '99.9', '7', '100.1', '3')); // contiguous pu===102

    releaseDepth();
    await new Promise((r) => setTimeout(r, 15));

    expect(ob.isSynced()).toBe(true);
    const snap = ob.getSnapshot(5);
    expect(snap.lastUpdateId).toBe(105);
    expect(snap.bestBid).toBe(99.9);
    expect(snap.bestAsk).toBe(100.1);
    ob.stop();
  });

  it('2. Detects pu !== prevFinalUpdateId sequence gap, marks unsynced, and triggers resync', async () => {
    let depthCall = 0;
    const mockRest = {
      getDepth: vi.fn(async () => {
        depthCall++;
        return {
          lastUpdateId: depthCall === 1 ? 100 : 200,
          bids: [{ price: 100, qty: 10 }],
          asks: [{ price: 101, qty: 10 }],
        };
      }),
    } as unknown as BinanceFuturesRestClient;

    const syncStates: boolean[] = [];
    const ob = new SynchronizedOrderBook('ETHUSDT', mockRest, {
      onSyncStateChange: (_sym, synced) => syncStates.push(synced),
    });

    ob.applySnapshotAndBufferedEvents(
      100,
      [{ price: 100, qty: 10 }],
      [{ price: 101, qty: 10 }],
      [makeDepthEvent('ETHUSDT', 100, 105, 99)]
    );
    expect(ob.isSynced()).toBe(true);

    // Next event has pu=104 instead of expected 105 -> gap!
    ob.handleDepthEvent(makeDepthEvent('ETHUSDT', 106, 110, 104));
    await new Promise((r) => setTimeout(r, 15));

    expect(syncStates).toContain(false);
    expect(mockRest.getDepth).toHaveBeenCalled();
    expect(ob.isSynced()).toBe(false); // awaiting bridge on snapshot 200 (since buffered event was u=110 < 200)
    ob.stop();
  });

  it('3. Recovers via exponential backoff retry when first REST snapshot fails', async () => {
    vi.useFakeTimers();
    let attempt = 0;
    const mockRest = {
      getDepth: vi.fn(async () => {
        attempt++;
        if (attempt === 1) {
          throw new Error('503 Binance depth temporarily unavailable');
        }
        return {
          lastUpdateId: 300,
          bids: [{ price: 50, qty: 20 }],
          asks: [{ price: 51, qty: 20 }],
        };
      }),
    } as unknown as BinanceFuturesRestClient;

    const ob = new SynchronizedOrderBook('SOLUSDT', mockRest, {
      baseRetryMs: 100,
      maxRetryMs: 500,
      maxResyncAttempts: 4,
    });

    ob.handleDepthEvent(makeDepthEvent('SOLUSDT', 298, 302, 297, '50.1', '8', '50.9', '8'));
    await vi.advanceTimersByTimeAsync(10);
    expect(ob.isSynced()).toBe(false);
    expect(ob.getStatus().resyncAttempts).toBe(1);
    expect(ob.getStatus().resyncError).toContain('503');

    // Advance past retry delay (100ms + max 25ms jitter)
    await vi.advanceTimersByTimeAsync(150);
    expect(attempt).toBe(2);
    expect(ob.isSynced()).toBe(true);
    expect(ob.getStatus().resyncError).toBeNull();
    expect(ob.getStatus().resyncAttempts).toBe(0);
    ob.stop();
  });

  it('4. Exceeding maxResyncAttempts captures resyncError cleanly without throwing unhandled rejection', async () => {
    vi.useFakeTimers();
    const mockRest = {
      getDepth: vi.fn(async () => {
        throw new Error('Permanent REST timeout');
      }),
    } as unknown as BinanceFuturesRestClient;

    const ob = new SynchronizedOrderBook('BTCUSDT', mockRest, {
      baseRetryMs: 50,
      maxRetryMs: 200,
      maxResyncAttempts: 2,
    });

    const ok = await ob.resync();
    expect(ok).toBe(false);
    expect(ob.getStatus().resyncAttempts).toBe(1);

    await vi.advanceTimersByTimeAsync(100);
    expect(ob.getStatus().resyncAttempts).toBe(2);

    // Exhausted retries: no further getDepth calls after 2nd retry fires
    await vi.advanceTimersByTimeAsync(1000);
    expect(mockRest.getDepth).toHaveBeenCalledTimes(3); // initial + 2 retries
    expect(ob.isSynced()).toBe(false);
    expect(ob.getStatus().resyncError).toBe('Permanent REST timeout');
    ob.stop();
  });

  it('5. Rejects bridge when U > lastUpdateId (snapshot older than buffer) and retries until newer snapshot syncs', async () => {
    vi.useFakeTimers();
    let callNum = 0;
    const mockRest = {
      getDepth: vi.fn(async () => {
        callNum++;
        return {
          // 1st snapshot too old (lastUpdateId=90 < buffered U=105); 2nd snapshot catches up (lastUpdateId=106)
          lastUpdateId: callNum === 1 ? 90 : 106,
          bids: [{ price: 100, qty: 5 }],
          asks: [{ price: 101, qty: 5 }],
        };
      }),
    } as unknown as BinanceFuturesRestClient;

    const ob = new SynchronizedOrderBook('ETHUSDT', mockRest, {
      baseRetryMs: 50,
      maxRetryMs: 200,
    });

    const pSync = ob.resync();
    // Feed event with U=105, u=108 while 1st snapshot (lastUpdateId=90) is resolving? Better push before retry:
    await pSync;
    // Empty buffer puts ob in awaitingBridge; feed U=105 (>90) -> rejected & schedules retry
    ob.handleDepthEvent(makeDepthEvent('ETHUSDT', 105, 108, 104, '100.2', '3', '100.8', '3'));
    expect(ob.isSynced()).toBe(false);
    expect(ob.getStatus().resyncError).toContain('Post-snapshot gap');

    await vi.advanceTimersByTimeAsync(100);
    expect(callNum).toBe(2);
    expect(ob.isSynced()).toBe(true); // buffered event U=105..u=108 bridges snapshot 106!
    ob.stop();
  });

  it('6. Empty buffer post-snapshot (awaitingBridge) stays unsynced until valid bridge arrives and rejects jumped event', async () => {
    vi.useFakeTimers();
    const mockRest = {
      getDepth: vi.fn(async () => ({
        lastUpdateId: 500,
        bids: [{ price: 200, qty: 10 }],
        asks: [{ price: 201, qty: 10 }],
      })),
    } as unknown as BinanceFuturesRestClient;

    const ob = new SynchronizedOrderBook('SOLUSDT', mockRest, { baseRetryMs: 100 });
    await ob.resync();

    expect(ob.isSynced()).toBe(false);
    expect(ob.getStatus().awaitingBridge).toBe(true);

    // Event with U > lastUpdateId (505 > 500) must NOT sync!
    ob.handleDepthEvent(makeDepthEvent('SOLUSDT', 505, 510, 504));
    expect(ob.isSynced()).toBe(false);
    expect(ob.getStatus().awaitingBridge).toBe(false);

    // Now test clean bridge arrival after fresh empty-buffer snapshot
    const ob2 = new SynchronizedOrderBook('SOLUSDT', mockRest, { baseRetryMs: 100 });
    await ob2.resync();
    expect(ob2.getStatus().awaitingBridge).toBe(true);

    ob2.handleDepthEvent(makeDepthEvent('SOLUSDT', 498, 502, 497, '200.5', '12', '200.9', '9'));
    expect(ob2.isSynced()).toBe(true);
    expect(ob2.getStatus().awaitingBridge).toBe(false);
    expect(ob2.getSnapshot(5).bestBid).toBe(200.5);

    ob.stop();
    ob2.stop();
  });

  it('7. Ignores duplicate or stale events (u <= lastUpdateId) cleanly without firing gap or corrupting book', () => {
    const mockRest = { getDepth: vi.fn() } as unknown as BinanceFuturesRestClient;
    const ob = new SynchronizedOrderBook('BTCUSDT', mockRest);

    ob.applySnapshotAndBufferedEvents(
      1000,
      [{ price: 50000, qty: 2 }],
      [{ price: 50010, qty: 2 }],
      [makeDepthEvent('BTCUSDT', 999, 1002, 998, '50001', '3', '50009', '3')]
    );
    expect(ob.isSynced()).toBe(true);

    // Replay stale / duplicate updates with broken pu and older prices
    ob.handleDepthEvent(makeDepthEvent('BTCUSDT', 990, 1000, 980, '49000', '99', '51000', '99'));
    ob.handleDepthEvent(makeDepthEvent('BTCUSDT', 999, 1002, 990, '49000', '99', '51000', '99'));

    expect(ob.isSynced()).toBe(true);
    expect(mockRest.getDepth).not.toHaveBeenCalled();
    expect(ob.getSnapshot(5).bestBid).toBe(50001);
    expect(ob.getSnapshot(5).bestAsk).toBe(50009);
    ob.stop();
  });

  it('8. stop() cancels pending retry timer cleanly so zero callbacks fire afterwards', async () => {
    vi.useFakeTimers();
    const mockRest = {
      getDepth: vi.fn(async () => {
        throw new Error('Network error');
      }),
    } as unknown as BinanceFuturesRestClient;

    const ob = new SynchronizedOrderBook('BTCUSDT', mockRest, { baseRetryMs: 50, maxResyncAttempts: 5 });
    await ob.resync();
    expect(mockRest.getDepth).toHaveBeenCalledTimes(1);

    ob.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(mockRest.getDepth).toHaveBeenCalledTimes(1);
  });

  it('9. BinanceWebSocketManager connects /public and /market streams, marks unsynced on close, and resyncs ALL symbols on reconnect', async () => {
    vi.useFakeTimers();
    const sockets: Array<{ url: string; socket: MockSocket }> = [];
    const mockRest = {
      hasCredentials: () => false,
      getDepth: vi.fn(async (sym: string) => ({
        lastUpdateId: 700,
        bids: [{ price: sym === 'BTCUSDT' ? 60000 : 3000, qty: 5 }],
        asks: [{ price: sym === 'BTCUSDT' ? 60010 : 3001, qty: 5 }],
      })),
    } as unknown as BinanceFuturesRestClient;

    const books = new Map<string, SynchronizedOrderBook>([
      ['BTCUSDT', new SynchronizedOrderBook('BTCUSDT', mockRest)],
      ['ETHUSDT', new SynchronizedOrderBook('ETHUSDT', mockRest)],
    ]);

    for (const [sym, ob] of books.entries()) {
      ob.applySnapshotAndBufferedEvents(
        500,
        [{ price: 100, qty: 1 }],
        [{ price: 101, qty: 1 }],
        [makeDepthEvent(sym, 499, 501, 498)]
      );
      expect(ob.isSynced()).toBe(true);
    }

    const wsMgr = new BinanceWebSocketManager(
      mockRest,
      {
        onMarketStreamStateChange: (connected, isReconnect) => {
          if (!connected) {
            for (const ob of books.values()) ob.markUnsynced('WS closed');
          } else if (isReconnect) {
            for (const ob of books.values()) void ob.invalidateAndResync('WS reconnected');
          }
        },
      },
      {
        wsFactory: (url: string) => {
          const s = new MockSocket();
          sockets.push({ url, socket: s });
          return s as unknown as WebSocket;
        },
        reconnectBaseDelayMs: 50,
      }
    );

    await wsMgr.setMarketSubscriptions(['BTCUSDT', 'ETHUSDT']);
    expect(sockets).toHaveLength(2);
    expect(sockets.some((entry) => entry.url.includes('/public/stream?streams=') && entry.url.includes('@depth@100ms'))).toBe(true);
    expect(
      sockets.some(
        (entry) =>
          entry.url.includes('/market/stream?streams=') &&
          entry.url.includes('@kline_1m') &&
          entry.url.includes('@aggTrade')
      )
    ).toBe(true);

    sockets[0].socket.simulateOpen();
    sockets[1].socket.simulateOpen();
    expect(wsMgr.isMarketConnected()).toBe(true);
    expect(books.get('BTCUSDT')!.isSynced()).toBe(true);
    expect(books.get('ETHUSDT')!.isSynced()).toBe(true);

    // Simulate /public WS drop -> all orderbooks MUST become unsynced immediately
    sockets[0].socket.close();
    expect(wsMgr.isMarketConnected()).toBe(false);
    expect(books.get('BTCUSDT')!.isSynced()).toBe(false);
    expect(books.get('ETHUSDT')!.isSynced()).toBe(false);

    // Advance reconnect timer -> new /public WS connects with isReconnect=true -> invalidateAndResync across ALL symbols!
    await vi.advanceTimersByTimeAsync(75);
    expect(sockets).toHaveLength(3);
    sockets[2].socket.simulateOpen();
    await vi.advanceTimersByTimeAsync(10);

    expect(mockRest.getDepth).toHaveBeenCalledWith('BTCUSDT', 1000);
    expect(mockRest.getDepth).toHaveBeenCalledWith('ETHUSDT', 1000);

    await wsMgr.shutdown();
    for (const ob of books.values()) ob.stop();
  });

  it('10. NizarQuantEngine blocks evaluateSymbolOnBarClose when !ob.isSynced() and recovers READY state once resynced', async () => {
    const engine = new NizarQuantEngine();
    const internal = engine as unknown as {
      contractSpecs: Map<string, ContractSpec>;
      orderBooks: Map<string, SynchronizedOrderBook>;
      candles: Map<string, Record<string, Candle[]>>;
      activeSymbols: string[];
      topCandidates: Array<{ symbol: string }>;
      restClient: { hasCredentials: () => boolean };
      wsManager: {
        isMarketConnected: () => boolean;
        getLastMarketMessageAt: () => number;
        isUserConnected: () => boolean;
      };
      account: { connected: boolean; canTrade: boolean; canWithdraw: boolean };
      mlClassifier: GradientBoostedClassifier;
      lastTimeSyncedAt: number;
      lastReconciledAt: number;
      state: string;
      syncDerivedEngineState: () => void;
    };

    const mockRest = {
      hasCredentials: () => true,
      getDepth: vi.fn(async () => ({
        lastUpdateId: 900,
        bids: [{ price: 100, qty: 10 }],
        asks: [{ price: 100.1, qty: 10 }],
      })),
    } as unknown as BinanceFuturesRestClient;

    const ob = new SynchronizedOrderBook('BTCUSDT', mockRest);
    internal.contractSpecs.set('BTCUSDT', makeSpec('BTCUSDT'));
    internal.orderBooks.set('BTCUSDT', ob);
    internal.activeSymbols = ['BTCUSDT'];
    internal.topCandidates = [{ symbol: 'BTCUSDT' }];
    internal.candles.set('BTCUSDT', {
      '1m': makeCandles(40, 60_000),
      '5m': makeCandles(30, 300_000),
      '15m': makeCandles(20, 900_000),
      '1h': makeCandles(20, 3_600_000),
    });

    internal.restClient.hasCredentials = () => true;
    internal.wsManager.isMarketConnected = () => true;
    internal.wsManager.getLastMarketMessageAt = () => Date.now();
    internal.wsManager.isUserConnected = () => true;
    internal.account = { connected: true, canTrade: true, canWithdraw: false };
    internal.lastTimeSyncedAt = Date.now();
    internal.lastReconciledAt = Date.now();
    internal.mlClassifier = new GradientBoostedClassifier({
      version: 'test-1',
      baseScore: 0,
      learningRate: 0.1,
      trees: [{ isLeaf: true, leafValue: 0.2 }],
      platt: { a: -1, b: 0 },
      featureMeans: [],
      featureStds: [],
    });

    // Unsynced orderbook -> evaluateSymbolOnBarClose must exit early & readiness state is SCANNING
    const getSnapshotSpy = vi.spyOn(ob, 'getSnapshot');
    await engine.evaluateSymbolOnBarClose('BTCUSDT');
    expect(getSnapshotSpy).not.toHaveBeenCalled();

    internal.syncDerivedEngineState();
    expect(internal.state).toBe('SCANNING');

    // Sync orderbook -> evaluateSymbolOnBarClose proceeds & state returns to READY!
    ob.applySnapshotAndBufferedEvents(
      900,
      [{ price: 100, qty: 10 }],
      [{ price: 100.1, qty: 10 }],
      [makeDepthEvent('BTCUSDT', 899, 901, 898)]
    );
    await engine.evaluateSymbolOnBarClose('BTCUSDT');
    expect(getSnapshotSpy).toHaveBeenCalled();

    internal.syncDerivedEngineState();
    expect(internal.state).toBe('READY');

    await engine.shutdown();
  });
});
