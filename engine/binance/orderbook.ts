import type { OrderBookLevel, OrderBookSnapshot } from '../types';
import { logEvent } from '../utils/logger';
import type { BinanceFuturesRestClient } from './rest-client';

export interface DiffDepthEvent {
  symbol: string;
  eventTime: number;
  transactionTime: number;
  firstUpdateId: number; // U
  finalUpdateId: number; // u
  prevFinalUpdateId: number; // pu
  bids: [string, string][];
  asks: [string, string][];
}

export class SynchronizedOrderBook {
  private bids = new Map<number, number>();
  private asks = new Map<number, number>();
  private buffer: DiffDepthEvent[] = [];
  private lastUpdateId = 0;
  private prevFinalUpdateId = 0;
  private synced = false;
  private syncing = false;
  private updatedAt = 0;
  private previousDepthNotional = 0;

  constructor(
    public readonly symbol: string,
    private readonly restClient: BinanceFuturesRestClient
  ) {}

  public isSynced(): boolean {
    return this.synced;
  }

  public getUpdatedAt(): number {
    return this.updatedAt;
  }

  public getPreviousDepthNotional(): number {
    return this.previousDepthNotional;
  }

  public handleDepthEvent(event: DiffDepthEvent): void {
    if (event.symbol !== this.symbol) return;

    if (!this.synced) {
      this.buffer.push(event);
      if (this.buffer.length > 500) {
        this.buffer.shift();
      }
      if (!this.syncing) {
        void this.resync();
      }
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
      this.buffer = [event];
      void this.resync();
      return;
    }

    this.applyDelta(event);
  }

  public async resync(): Promise<boolean> {
    if (this.syncing) return false;
    this.syncing = true;
    this.synced = false;

    try {
      const snap = await this.restClient.getDepth(this.symbol, 1000);
      this.bids.clear();
      this.asks.clear();

      for (const b of snap.bids) {
        if (b.qty > 0) this.bids.set(b.price, b.qty);
      }
      for (const a of snap.asks) {
        if (a.qty > 0) this.asks.set(a.price, a.qty);
      }
      this.lastUpdateId = snap.lastUpdateId;

      // Discard buffered events where u < lastUpdateId
      const remaining = this.buffer.filter((ev) => ev.finalUpdateId >= this.lastUpdateId);
      this.buffer = [];

      if (remaining.length === 0) {
        // Wait for next buffered events or treat clean snapshot as anchor if stream quiet
        this.prevFinalUpdateId = this.lastUpdateId;
        this.synced = true;
        this.updatedAt = Date.now();
        return true;
      }

      // Find first event where U <= lastUpdateId && u >= lastUpdateId
      let alignedIdx = remaining.findIndex(
        (ev) => ev.firstUpdateId <= this.lastUpdateId && ev.finalUpdateId >= this.lastUpdateId
      );

      if (alignedIdx === -1) {
        // Snapshot may already be newer than older buffered events; check if first event has U > lastUpdateId
        if (remaining[0].firstUpdateId > this.lastUpdateId) {
          logEvent('WARN', 'orderbook', 'Depth snapshot older than buffer; retrying resync', {
            symbol: this.symbol,
          });
          this.syncing = false;
          return false;
        }
        alignedIdx = 0;
      }

      this.prevFinalUpdateId = remaining[alignedIdx].prevFinalUpdateId;
      for (let i = alignedIdx; i < remaining.length; i++) {
        const ev = remaining[i];
        if (i > alignedIdx && ev.prevFinalUpdateId !== this.prevFinalUpdateId) {
          this.synced = false;
          this.syncing = false;
          return false;
        }
        this.applyDelta(ev);
      }

      this.synced = true;
      this.updatedAt = Date.now();
      return true;
    } catch (err) {
      logEvent('ERROR', 'orderbook', 'Order book resync failed', {
        symbol: this.symbol,
        error: err instanceof Error ? err.message : String(err),
      });
      this.synced = false;
      return false;
    } finally {
      this.syncing = false;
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
      this.updatedAt = Date.now();
      return true;
    }

    const firstIdx = valid.findIndex(
      (e) => e.firstUpdateId <= lastUpdateId && e.finalUpdateId >= lastUpdateId
    );
    if (firstIdx === -1) {
      this.synced = false;
      return false;
    }

    for (let i = firstIdx; i < valid.length; i++) {
      const ev = valid[i];
      if (i > firstIdx && ev.prevFinalUpdateId !== this.prevFinalUpdateId) {
        this.synced = false;
        return false;
      }
      this.applyDelta(ev);
    }
    this.synced = true;
    this.updatedAt = Date.now();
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
