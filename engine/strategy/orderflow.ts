import type {
  AggTradeEvent,
  OrderBookLevel,
  OrderBookSnapshot,
  OrderFlowMetrics,
} from '../types';

export class OrderFlowTracker {
  private tradesBySymbol = new Map<string, AggTradeEvent[]>();
  private prevDepthBySymbol = new Map<string, { bidNotional: number; askNotional: number }>();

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
    const notionals: number[] = [];

    for (const t of trades) {
      notionals.push(t.notional);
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

    // Price response to aggressive volume (absorption check)
    let priceResponseRatio = 0;
    let absorptionScore = 0;
    if (trades.length >= 4 && totalVol > 0) {
      const firstPrice = trades[0].price;
      const lastPrice = trades[trades.length - 1].price;
      const pctMove = firstPrice > 0 ? Math.abs(lastPrice - firstPrice) / firstPrice : 0;
      const netImbalanceAbs = Math.abs(volumeDelta);
      // High aggressive imbalance with tiny net price displacement -> absorption
      priceResponseRatio = netImbalanceAbs > 0 ? (pctMove * 10000) / (netImbalanceAbs / 10000) : 0;
      if (Math.abs(tradeImbalance) > 0.25 && pctMove < 0.0008 && totalVol > 20_000) {
        absorptionScore = Math.min(1, Math.abs(tradeImbalance) * 1.5);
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

      const prev = this.prevDepthBySymbol.get(symbol);
      const totalDepth = bidDepthNotional + askDepthNotional;
      if (prev && prev.bidNotional + prev.askNotional > 0) {
        const prevTotal = prev.bidNotional + prev.askNotional;
        depthChangeRatio = (totalDepth - prevTotal) / prevTotal;
        // > 45% sudden depth drop in top 20 levels
        if (depthChangeRatio < -0.45) {
          suddenLiquidityRemoval = true;
        }
      }
      this.prevDepthBySymbol.set(symbol, { bidNotional: bidDepthNotional, askNotional: askDepthNotional });

      bidWalls = detectWalls(l20Bids);
      askWalls = detectWalls(l20Asks);

      // Market impact estimate for a $10,000 market buy order walking asks
      marketImpactBpsPer10k = estimateWalkImpactBps(book.asks, book.midPrice, 10_000);
    }

    return {
      symbol,
      windowMs,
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
      marketImpactBpsPer10k,
      priceResponseRatio,
      capturedAt: now,
    };
  }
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
