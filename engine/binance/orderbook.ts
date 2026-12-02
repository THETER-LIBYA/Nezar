import type { ExchangeId, OrderBookLevel, OrderBookSnapshot } from '../types';
import { logEvent } from '../utils/logger';

export interface DepthSnapshotProvider {
  exchangeId?: ExchangeId;
  getDepth(
    symbol: string,
    limit?: 5 | 10 | 20 | 50 | 100 | 500 | 1000
  ): Promise<{ lastUpdateId: number; bids: OrderBookLevel[]; asks: OrderBookLevel[] }>;
}

export interface DiffDepthEvent {
  symbol: string;
  eventTime: number;
  transactionTime: number;
  firstUpdateId: number; // U (or version start on MEXC)
  finalUpdateId: number; // u (or version on MEXC)
  prevFinalUpdateId: number; // pu (or version - 1 on MEXC)
  bids: [string, string][];
  asks: [string, string][];
  isFullSnapshot?: boolean;
}

export interface OrderBookOptions {
  exchangeId?: ExchangeId;
  maxResyncAttempts?: number;
  baseRetryMs?: number;
  maxRetryMs?: number;
  onSyncStateChange?: (symbol: string, synced: boolean, reason?: string) => void;
}

export interface OrderBookStatus {
  symbol: string;
  synced: boolean;
  syncing: boolean;
  awaitingBridge: boolean;
  lastUpdateId: number;
  resyncAttempts: number;
  resyncError: string | null;
  updatedAt: number;
}

export class SynchronizedOrderBook {
  private bids = new Map<number, number>();
  private asks = new Map<number, number>();
  private buffer: DiffDepthEvent[] = [];
  private lastUpdateId = 0;
  private prevFinalUpdateId = 0;
  private synced = false;
  private syncing = false;
  private awaitingBridge = false;
  private pendingForcedResync = false;
  private stopped = false;
  private updatedAt = 0;
  private previousDepthNotional = 0;
  private resyncAttempts = 0;
  private resyncError: string | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly exchangeId: ExchangeId;
  private readonly maxResyncAttempts: number;
  private readonly baseRetryMs: number;
  private readonly maxRetryMs: number;
  private readonly onSyncStateChange?: (symbol: string, synced: boolean, reason?: string) => void;

  constructor(
    public readonly symbol: string,
    private readonly restClient: DepthSnapshotProvider,
    options: OrderBookOptions = {}
  ) {
    this.exchangeId = options.exchangeId ?? restClient.exchangeId ?? 'binance';
    this.maxResyncAttempts = options.maxResyncAttempts ?? 6;
    this.baseRetryMs = options.baseRetryMs ?? 500;
    this.maxRetryMs = options.maxRetryMs ?? 15_000;
    this.onSyncStateChange = options.onSyncStateChange;
  }

  public isSynced(): boolean {
    return this.synced;
  }

  public getUpdatedAt(): number {
    return this.updatedAt;
  }

  public getPreviousDepthNotional(): number {
    return this.previousDepthNotional;
  }

  public getStatus(): OrderBookStatus {
    return {
      symbol: this.symbol,
      synced: this.synced,
      syncing: this.syncing,
      awaitingBridge: this.awaitingBridge,
      lastUpdateId: this.lastUpdateId,
      resyncAttempts: this.resyncAttempts,
      resyncError: this.resyncError,
      updatedAt: this.updatedAt,
    };
  }

  public markUnsynced(reason = 'Stream invalidated'): void {
    const wasSynced = this.synced;
    this.synced = false;
    this.awaitingBridge = false;
    this.buffer = [];
    this.resyncError = reason;
    this.clearRetryTimer();
    if (wasSynced) {
      this.onSyncStateChange?.(this.symbol, false, reason);
    }
  }

  public async invalidateAndResync(reason = 'Forced orderbook resync'): Promise<boolean> {
    this.stopped = false;
    this.clearRetryTimer();
    this.resyncAttempts = 0;
    this.resyncError = null;
    this.markUnsynced(reason);
    if (this.syncing) {
      this.pendingForcedResync = true;
      return false;
    }
    return this.resync();
  }

  public stop(): void {
    this.stopped = true;
    this.clearRetryTimer();
    this.buffer = [];
    this.syncing = false;
    this.awaitingBridge = false;
    this.pendingForcedResync = false;
    if (this.synced) {
      this.synced = false;
      this.onSyncStateChange?.(this.symbol, false, 'Stopped');
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private scheduleRetry(reason: string): void {
    if (this.stopped || this.retryTimer) return;
    this.resyncError = reason;
    if (this.resyncAttempts >= this.maxResyncAttempts) {
      logEvent('ERROR', 'orderbook', 'Max orderbook resync attempts reached', {
        symbol: this.symbol,
        attempts: this.resyncAttempts,
        reason,
      });
      return;
    }

    this.resyncAttempts += 1;
    const baseDelay = Math.min(this.maxRetryMs, this.baseRetryMs * Math.pow(2, this.resyncAttempts - 1));
    const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(baseDelay * 0.25)));
    const delayMs = baseDelay + jitter;

    logEvent('WARN', 'orderbook', `Scheduling orderbook resync attempt ${this.resyncAttempts}/${this.maxResyncAttempts}`, {
      symbol: this.symbol,
      delayMs,
      reason,
    });

    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.stopped && !this.synced) {
        void this.resync();
      }
    }, delayMs);
  }

  public handleDepthEvent(event: DiffDepthEvent): void {
    if (this.stopped || event.symbol !== this.symbol) return;

    // MEXC full snapshot push or monotonic version mode
    if (this.exchangeId === 'mexc') {
      if (event.isFullSnapshot) {
        this.bids.clear();
        this.asks.clear();
        for (const [priceStr, qtyStr] of event.bids) {
          const p = Number(priceStr);
          const q = Number(qtyStr);
          if (q > 0) this.bids.set(p, q);
        }
        for (const [priceStr, qtyStr] of event.asks) {
          const p = Number(priceStr);
          const q = Number(qtyStr);
          if (q > 0) this.asks.set(p, q);
        }
        this.lastUpdateId = Math.max(this.lastUpdateId, event.finalUpdateId || Date.now());
        this.prevFinalUpdateId = this.lastUpdateId;
        this.awaitingBridge = false;
        this.resyncAttempts = 0;
        this.resyncError = null;
        this.updatedAt = Date.now();
        if (!this.synced) {
          this.synced = true;
          this.onSyncStateChange?.(this.symbol, true);
        }
        return;
      }

      if (!this.synced && this.awaitingBridge && !this.syncing) {
        if (event.finalUpdateId > 0 && event.finalUpdateId < this.lastUpdateId) return;
        this.awaitingBridge = false;
        this.applyDelta(event);
        this.synced = true;
        this.resyncAttempts = 0;
        this.resyncError = null;
        this.onSyncStateChange?.(this.symbol, true);
        return;
      }

      if (!this.synced) {
        const lastBuf = this.buffer[this.buffer.length - 1];
        if (!lastBuf || event.finalUpdateId > lastBuf.finalUpdateId || event.finalUpdateId === 0) {
          this.buffer.push(event);
          if (this.buffer.length > 500) this.buffer.shift();
        }
        if (!this.syncing && !this.retryTimer) {
          void this.resync();
        }
        return;
      }

      if (event.finalUpdateId > 0 && event.finalUpdateId <= this.lastUpdateId) {
        return;
      }
      // On MEXC incremental depth, large version jumps indicate missed packets -> resync
      if (
        event.firstUpdateId > 0 &&
        this.lastUpdateId > 0 &&
        event.firstUpdateId > this.lastUpdateId + 50
      ) {
        this.synced = false;
        this.awaitingBridge = false;
        this.buffer = [event];
        this.onSyncStateChange?.(this.symbol, false, 'MEXC depth version gap');
        this.clearRetryTimer();
        void this.resync();
        return;
      }

      this.applyDelta(event);
      return;
    }

    // If snapshot succeeded while buffer was empty, validate first bridging event strictly
    if (!this.synced && this.awaitingBridge && !this.syncing) {
      if (event.finalUpdateId < this.lastUpdateId) {
        return;
      }
      const bridgesSnapshot =
        (event.firstUpdateId <= this.lastUpdateId && event.finalUpdateId >= this.lastUpdateId) ||
        event.prevFinalUpdateId === this.lastUpdateId ||
        event.firstUpdateId === this.lastUpdateId + 1;

      if (bridgesSnapshot) {
        this.awaitingBridge = false;
        this.applyDelta(event);
        this.synced = true;
        this.resyncAttempts = 0;
        this.resyncError = null;
        this.onSyncStateChange?.(this.symbol, true);
        return;
      }

      // Event jumped past snapshot (U > lastUpdateId and pu !== lastUpdateId) -> resync
      this.awaitingBridge = false;
      this.buffer = [event];
      this.scheduleRetry('Post-snapshot gap detected (U > lastUpdateId)');
      return;
    }

    if (!this.synced) {
      // Buffer events while unsynced / syncing (keep latest unique sequence)
      const lastBuf = this.buffer[this.buffer.length - 1];
      if (!lastBuf || event.finalUpdateId > lastBuf.finalUpdateId) {
        this.buffer.push(event);
        if (this.buffer.length > 500) {
          this.buffer.shift();
        }
      }
      if (!this.syncing && !this.retryTimer) {
        void this.resync();
      }
      return;
    }

    // Deduplicate stale or already-applied updates
    if (event.finalUpdateId <= this.lastUpdateId) {
      return;
    }

    // Binance USD-M Futures continuity rule: event.pu === previous event's u
    if (event.prevFinalUpdateId !== this.prevFinalUpdateId) {
      logEvent('WARN', 'orderbook', 'Order book sequence gap detected; triggering resync', {
        symbol: this.symbol,
        expectedPu: this.prevFinalUpdateId,
        actualPu: event.prevFinalUpdateId,
      });
      this.synced = false;
      this.awaitingBridge = false;
      this.buffer = [event];
      this.onSyncStateChange?.(this.symbol, false, 'Sequence gap (pu mismatch)');
      this.clearRetryTimer();
      void this.resync();
      return;
    }

    this.applyDelta(event);
  }

  public async resync(): Promise<boolean> {
    if (this.stopped || this.syncing) return false;
    this.clearRetryTimer();
    this.syncing = true;
    const wasSynced = this.synced;
    this.synced = false;
    this.awaitingBridge = false;
    if (wasSynced) {
      this.onSyncStateChange?.(this.symbol, false, 'Resync started');
    }

    try {
      const snap = await this.restClient.getDepth(this.symbol, 1000);
      if (this.stopped) return false;

      if (this.pendingForcedResync) {
        this.pendingForcedResync = false;
        this.syncing = false;
        return this.resync();
      }

      this.bids.clear();
      this.asks.clear();

      for (const b of snap.bids) {
        if (b.qty > 0) this.bids.set(b.price, b.qty);
      }
      for (const a of snap.asks) {
        if (a.qty > 0) this.asks.set(a.price, a.qty);
      }
      this.lastUpdateId = snap.lastUpdateId;

      // Discard buffered events where u < lastUpdateId and deduplicate
      const seenIds = new Set<number>();
      const remaining = this.buffer
        .filter((ev) => {
          if (ev.finalUpdateId < this.lastUpdateId) return false;
          if (seenIds.has(ev.finalUpdateId)) return false;
          seenIds.add(ev.finalUpdateId);
          return true;
        })
        .sort((a, b) => a.finalUpdateId - b.finalUpdateId);
      this.buffer = [];

      if (remaining.length === 0) {
        // MEXC REST depth snapshot already contains full L2 depth & updates on next push
        if (this.exchangeId === 'mexc' && (this.bids.size > 0 || this.asks.size > 0)) {
          this.prevFinalUpdateId = this.lastUpdateId;
          this.awaitingBridge = false;
          this.synced = true;
          this.resyncAttempts = 0;
          this.resyncError = null;
          this.updatedAt = Date.now();
          this.onSyncStateChange?.(this.symbol, true);
          return true;
        }
        // Snapshot hydrated cleanly; await first post-snapshot bridging event before marking synced=true
        this.prevFinalUpdateId = this.lastUpdateId;
        this.awaitingBridge = true;
        this.synced = false;
        this.updatedAt = Date.now();
        return false;
      }

      if (this.exchangeId === 'mexc') {
        for (const ev of remaining) {
          this.applyDelta(ev);
        }
        this.synced = true;
        this.awaitingBridge = false;
        this.resyncAttempts = 0;
        this.resyncError = null;
        this.updatedAt = Date.now();
        this.onSyncStateChange?.(this.symbol, true);
        return true;
      }

      // Find first bridging event: U <= lastUpdateId <= u OR pu === lastUpdateId OR U === lastUpdateId + 1
      let alignedIdx = remaining.findIndex(
        (ev) => ev.firstUpdateId <= this.lastUpdateId && ev.finalUpdateId >= this.lastUpdateId
      );

      if (alignedIdx === -1) {
        const first = remaining[0];
        if (first.prevFinalUpdateId === this.lastUpdateId || first.firstUpdateId === this.lastUpdateId + 1) {
          alignedIdx = 0;
        } else if (first.firstUpdateId > this.lastUpdateId) {
          const reason = `Depth snapshot (${this.lastUpdateId}) older than buffered U (${first.firstUpdateId})`;
          logEvent('WARN', 'orderbook', 'Depth snapshot older than buffer; retrying resync', {
            symbol: this.symbol,
            snapshotId: this.lastUpdateId,
            firstBufferedU: first.firstUpdateId,
          });
          this.synced = false;
          this.scheduleRetry(reason);
          return false;
        } else {
          alignedIdx = 0;
        }
      }

      this.prevFinalUpdateId = remaining[alignedIdx].prevFinalUpdateId;
      for (let i = alignedIdx; i < remaining.length; i++) {
        const ev = remaining[i];
        if (i > alignedIdx && ev.prevFinalUpdateId !== this.prevFinalUpdateId) {
          this.synced = false;
          this.buffer = remaining.slice(i);
          this.scheduleRetry('Gap inside buffered delta replay');
          return false;
        }
        this.applyDelta(ev);
      }

      this.synced = true;
      this.awaitingBridge = false;
      this.resyncAttempts = 0;
      this.resyncError = null;
      this.updatedAt = Date.now();
      this.onSyncStateChange?.(this.symbol, true);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logEvent('ERROR', 'orderbook', 'Order book resync failed', {
        symbol: this.symbol,
        error: msg,
      });
      this.synced = false;
      this.awaitingBridge = false;
      this.scheduleRetry(msg);
      return false;
    } finally {
      this.syncing = false;
      if (this.pendingForcedResync && !this.stopped) {
        this.pendingForcedResync = false;
        void this.resync();
      }
    }
  }

  /**
   * Direct deterministic test/snapshot hydration helper (used by unit tests & initial REST fallback)
   */
  public applySnapshotAndBufferedEvents(
    lastUpdateId: number,
    bids: OrderBookLevel[],
    asks: OrderBookLevel[],
    events: DiffDepthEvent[]
  ): boolean {
    this.bids.clear();
    this.asks.clear();
    for (const b of bids) if (b.qty > 0) this.bids.set(b.price, b.qty);
    for (const a of asks) if (a.qty > 0) this.asks.set(a.price, a.qty);
    this.lastUpdateId = lastUpdateId;

    const valid = events.filter((e) => e.finalUpdateId >= lastUpdateId);
    if (valid.length === 0) {
      this.prevFinalUpdateId = lastUpdateId;
      this.synced = true;
      this.awaitingBridge = false;
      this.updatedAt = Date.now();
      return true;
    }

    let firstIdx = valid.findIndex(
      (e) => e.firstUpdateId <= lastUpdateId && e.finalUpdateId >= lastUpdateId
    );
    if (firstIdx === -1) {
      if (valid[0].prevFinalUpdateId === lastUpdateId || valid[0].firstUpdateId === lastUpdateId + 1) {
        firstIdx = 0;
      } else {
        this.synced = false;
        return false;
      }
    }

    this.prevFinalUpdateId = valid[firstIdx].prevFinalUpdateId;
    for (let i = firstIdx; i < valid.length; i++) {
      const ev = valid[i];
      if (i > firstIdx && ev.prevFinalUpdateId !== this.prevFinalUpdateId) {
        this.synced = false;
        return false;
      }
      this.applyDelta(ev);
    }
    this.synced = true;
    this.awaitingBridge = false;
    this.resyncAttempts = 0;
    this.resyncError = null;
    this.updatedAt = Date.now();
    this.onSyncStateChange?.(this.symbol, true);
    return true;
  }

  private applyDelta(event: DiffDepthEvent): void {
    const snapBefore = this.computeTopNotional(10);
    if (snapBefore > 0) {
      this.previousDepthNotional = snapBefore;
    }

    for (const [priceStr, qtyStr] of event.bids) {
      const price = Number(priceStr);
      const qty = Number(qtyStr);
      if (qty === 0) this.bids.delete(price);
      else this.bids.set(price, qty);
    }

    for (const [priceStr, qtyStr] of event.asks) {
      const price = Number(priceStr);
      const qty = Number(qtyStr);
      if (qty === 0) this.asks.delete(price);
      else this.asks.set(price, qty);
    }

    this.lastUpdateId = event.finalUpdateId;
    this.prevFinalUpdateId = event.finalUpdateId;
    this.updatedAt = Date.now();
  }

  private computeTopNotional(depth: number): number {
    const bids = Array.from(this.bids.entries())
      .sort((a, b) => b[0] - a[0])
      .slice(0, depth);
    const asks = Array.from(this.asks.entries())
      .sort((a, b) => a[0] - b[0])
      .slice(0, depth);

    let total = 0;
    for (const [p, q] of bids) total += p * q;
    for (const [p, q] of asks) total += p * q;
    return total;
  }

  public getSnapshot(levels = 25): OrderBookSnapshot {
    const sortedBids = Array.from(this.bids.entries())
      .sort((a, b) => b[0] - a[0])
      .slice(0, levels)
      .map(([price, qty]) => ({ price, qty }));

    const sortedAsks = Array.from(this.asks.entries())
      .sort((a, b) => a[0] - b[0])
      .slice(0, levels)
      .map(([price, qty]) => ({ price, qty }));

    const bestBid = sortedBids[0]?.price ?? 0;
    const bestAsk = sortedAsks[0]?.price ?? 0;
    const midPrice = bestBid > 0 && bestAsk > 0 ? (bestBid + bestAsk) / 2 : 0;
    const spreadBps = midPrice > 0 ? ((bestAsk - bestBid) / midPrice) * 10000 : 0;

    return {
      symbol: this.symbol,
      lastUpdateId: this.lastUpdateId,
      synced: this.synced,
      bids: sortedBids,
      asks: sortedAsks,
      bestBid,
      bestAsk,
      midPrice,
      spreadBps,
      updatedAt: this.updatedAt,
    };
  }
}
