import type {
  AggTradeEvent,
  OrderBookLevel,
  OrderBookSnapshot,
  OrderFlowMetrics,
} from '../types';

export class OrderFlowTracker {
  private tradesBySymbol = new Map<string, AggTradeEvent[]>();
  private depthHistoryBySymbol = new Map<
    string,
    Array<{ ts: number; bidNotional: number; askNotional: number; spreadBps: number }>
  >();

  public recordAggTrade(trade: AggTradeEvent): void {
    const arr = this.tradesBySymbol.get(trade.symbol) ?? [];
    arr.push(trade);
    const cutoff = Date.now() - 180_000; // Keep 3 minutes rolling trade tape
    while (arr.length > 0 && arr[0].timestamp < cutoff) {
      arr.shift();
    }
    if (arr.length > 5000) {
      arr.splice(0, arr.length - 5000);
    }
    this.tradesBySymbol.set(trade.symbol, arr);
  }

  public pruneSymbols(activeSymbols: Set<string>): void {
    for (const sym of this.tradesBySymbol.keys()) {
      if (!activeSymbols.has(sym)) this.tradesBySymbol.delete(sym);
    }
    for (const sym of this.depthHistoryBySymbol.keys()) {
      if (!activeSymbols.has(sym)) this.depthHistoryBySymbol.delete(sym);
    }
  }

  public computeMetrics(
    symbol: string,
    book: OrderBookSnapshot | null,
    windowMs = 60_000
  ): OrderFlowMetrics {
    const now = Date.now();
    const trades = (this.tradesBySymbol.get(symbol) ?? []).filter(
      (t) => now - t.timestamp <= windowMs
    );

    let aggressiveBuyVolume = 0;
    let aggressiveSellVolume = 0;
    let recent5sVolume = 0;
    const notionals: number[] = [];

    for (const t of trades) {
      notionals.push(t.notional);
      if (now - t.timestamp <= 5_000) {
        recent5sVolume += t.notional;
      }
      if (t.isBuyerMaker) {
        // Buyer was maker -> taker was seller -> aggressive sell
        aggressiveSellVolume += t.notional;
      } else {
        // Buyer was taker -> aggressive buy
        aggressiveBuyVolume += t.notional;
      }
    }

    const totalVol = aggressiveBuyVolume + aggressiveSellVolume;
    const volumeDelta = aggressiveBuyVolume - aggressiveSellVolume;
    const tradeImbalance = totalVol > 0 ? volumeDelta / totalVol : 0;

    // Large trade detection (> max($5,000, 95th percentile of window))
    let largeTradesCount = 0;
    if (notionals.length >= 10) {
      const sorted = [...notionals].sort((a, b) => a - b);
      const p95 = sorted[Math.floor(sorted.length * 0.95)];
      const threshold = Math.max(5000, p95);
      largeTradesCount = notionals.filter((n) => n >= threshold).length;
    }

    // Directional Absorption check: heavy aggressive flow on one side with minimal price response
    let priceResponseRatio = 0;
    let absorptionScore = 0;
    let absorptionBias: 'BULLISH_ABSORPTION' | 'BEARISH_ABSORPTION' | 'NONE' = 'NONE';
    if (trades.length >= 4 && totalVol > 0) {
      const firstPrice = trades[0].price;
      const lastPrice = trades[trades.length - 1].price;
      const signedMove = firstPrice > 0 ? (lastPrice - firstPrice) / firstPrice : 0;
      const pctMove = Math.abs(signedMove);
      const netImbalanceAbs = Math.abs(volumeDelta);
      priceResponseRatio = netImbalanceAbs > 0 ? (pctMove * 10000) / (netImbalanceAbs / 10000) : 0;

      if (Math.abs(tradeImbalance) > 0.22 && pctMove < 0.0012 && totalVol > 15_000) {
        const flatness = Math.max(0, 1 - pctMove / 0.0012);
        absorptionScore = Number(Math.min(1, Math.abs(tradeImbalance) * (0.9 + 0.6 * flatness)).toFixed(4));
        if (tradeImbalance < -0.22 && signedMove >= -0.0005) {
          // Heavy aggressive selling failed to push price down -> passive bid absorption
          absorptionBias = 'BULLISH_ABSORPTION';
        } else if (tradeImbalance > 0.22 && signedMove <= 0.0005) {
          // Heavy aggressive buying failed to lift price -> passive ask absorption
          absorptionBias = 'BEARISH_ABSORPTION';
        }
      }
    }

    // Order book metrics (only trust if synced)
    let spreadBps = 0;
    let orderbookImbalanceL5 = 0;
    let orderbookImbalanceL20 = 0;
    let bidDepthNotional = 0;
    let askDepthNotional = 0;
    let depthChangeRatio = 0;
    let suddenLiquidityRemoval = false;
    let bidWalls: OrderBookLevel[] = [];
    let askWalls: OrderBookLevel[] = [];
    let marketImpactBpsPer10k = 0;

    if (book && book.synced && book.bids.length > 0 && book.asks.length > 0) {
      spreadBps = book.spreadBps;
      const l5Bids = book.bids.slice(0, 5).reduce((s, l) => s + l.price * l.qty, 0);
      const l5Asks = book.asks.slice(0, 5).reduce((s, l) => s + l.price * l.qty, 0);
      orderbookImbalanceL5 =
        l5Bids + l5Asks > 0 ? (l5Bids - l5Asks) / (l5Bids + l5Asks) : 0;

      const l20Bids = book.bids.slice(0, 20);
      const l20Asks = book.asks.slice(0, 20);
      bidDepthNotional = l20Bids.reduce((s, l) => s + l.price * l.qty, 0);
      askDepthNotional = l20Asks.reduce((s, l) => s + l.price * l.qty, 0);
      orderbookImbalanceL20 =
        bidDepthNotional + askDepthNotional > 0
          ? (bidDepthNotional - askDepthNotional) / (bidDepthNotional + askDepthNotional)
          : 0;

      const hist = this.depthHistoryBySymbol.get(symbol) ?? [];
      const totalDepth = bidDepthNotional + askDepthNotional;
      if (hist.length >= 1) {
        const medianTotal = medianOf(hist.map((h) => h.bidNotional + h.askNotional));
        const medianBid = medianOf(hist.map((h) => h.bidNotional));
        const medianAsk = medianOf(hist.map((h) => h.askNotional));
        const medianSpread = medianOf(hist.map((h) => h.spreadBps));

        if (medianTotal > 0) {
          depthChangeRatio = (totalDepth - medianTotal) / medianTotal;
          const bidDropRatio = medianBid > 0 ? (bidDepthNotional - medianBid) / medianBid : 0;
          const askDropRatio = medianAsk > 0 ? (askDepthNotional - medianAsk) / medianAsk : 0;
          const droppedNotional = Math.max(0, medianTotal - totalDepth);

          // Distinguish true cancellation-based liquidity removal from normal fills or minor book churn:
          // Require >45% total drop OR >55% asymmetric side drop AND not explained by executed volume
          const unexplainedByFills = droppedNotional > 0 && recent5sVolume < droppedNotional * 0.35;
          const sharpAsymmetricPull =
            (bidDropRatio < -0.55 || askDropRatio < -0.55) &&
            (spreadBps > Math.max(medianSpread * 1.25, 1.0) || unexplainedByFills);

          if ((depthChangeRatio < -0.45 && unexplainedByFills) || sharpAsymmetricPull) {
            suddenLiquidityRemoval = true;
          }
        }
      }

      hist.push({ ts: now, bidNotional: bidDepthNotional, askNotional: askDepthNotional, spreadBps });
      if (hist.length > 10) hist.shift();
      this.depthHistoryBySymbol.set(symbol, hist);

      bidWalls = detectWalls(l20Bids);
      askWalls = detectWalls(l20Asks);

      // Market impact estimate for a $10,000 market buy order walking asks
      marketImpactBpsPer10k = estimateWalkImpactBps(book.asks, book.midPrice, 10_000);
    }

    return {
      symbol,
      windowMs,
      dataSource: 'LIVE_L2_AGGTRADE',
      aggressiveBuyVolume,
      aggressiveSellVolume,
      volumeDelta,
      tradeImbalance,
      spreadBps,
      orderbookImbalanceL5,
      orderbookImbalanceL20,
      bidDepthNotional,
      askDepthNotional,
      depthChangeRatio,
      bidWalls,
      askWalls,
      suddenLiquidityRemoval,
      largeTradesCount,
      absorptionScore,
      absorptionBias,
      marketImpactBpsPer10k,
      priceResponseRatio,
      capturedAt: now,
    };
  }
}

function medianOf(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function detectWalls(levels: OrderBookLevel[]): OrderBookLevel[] {
  if (levels.length < 5) return [];
  const notionals = levels.map((l) => l.price * l.qty);
  const mean = notionals.reduce((a, b) => a + b, 0) / notionals.length;
  const variance =
    notionals.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / notionals.length;
  const std = Math.sqrt(variance);
  const threshold = mean + 2.5 * std;
  return levels.filter((l) => l.price * l.qty > threshold && l.price * l.qty > 15_000);
}

export function estimateWalkImpactBps(
  levels: OrderBookLevel[],
  midPrice: number,
  targetNotional: number
): number {
  if (levels.length === 0 || midPrice <= 0 || targetNotional <= 0) return 5;
  let remaining = targetNotional;
  let totalQty = 0;
  let totalSpent = 0;

  for (const lvl of levels) {
    const lvlNotional = lvl.price * lvl.qty;
    if (lvlNotional >= remaining) {
      const qtyNeeded = remaining / lvl.price;
      totalQty += qtyNeeded;
      totalSpent += remaining;
      remaining = 0;
      break;
    } else {
      totalQty += lvl.qty;
      totalSpent += lvlNotional;
      remaining -= lvlNotional;
    }
  }

  if (totalQty <= 0) return 15;
  const vwapFill = totalSpent / totalQty;
  const impactBps = Math.abs((vwapFill - midPrice) / midPrice) * 10000;
  // Penalize slightly if book was too thin to fill targetNotional
  return remaining > 0 ? impactBps + 8 : impactBps;
}
