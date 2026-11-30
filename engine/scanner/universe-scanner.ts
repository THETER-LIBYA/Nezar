import type { ContractSpec, ScannerCandidateSummary } from '../types';
import type { BinanceFuturesRestClient } from '../binance/rest-client';

const LOW_NOMINAL_PRIORITY_SET = new Set([
  '1000PEPEUSDT',
  '1000SHIBUSDT',
  '1000FLOKIUSDT',
  '1000BONKUSDT',
  'DOGEUSDT',
  'WIFUSDT',
  'PEPEUSDT',
  'SHIBUSDT',
  'FLOKIUSDT',
  'BONKUSDT',
]);

export interface ScannerOptions {
  maxActiveSymbols: number;
  minQuoteVolume24h: number;
  preferLowNominalPrice: boolean;
}

export class UniverseScanner {
  private lastScanAt = 0;
  private cachedCandidates: ScannerCandidateSummary[] = [];

  constructor(private readonly restClient: BinanceFuturesRestClient) {}

  public getCachedCandidates(): ScannerCandidateSummary[] {
    return this.cachedCandidates;
  }

  public async scanUniverse(
    specs: Map<string, ContractSpec>,
    opts: ScannerOptions
  ): Promise<ScannerCandidateSummary[]> {
    // Respect rate limits: avoid scanning full 24hr ticker more often than every 20 seconds
    if (Date.now() - this.lastScanAt < 20_000 && this.cachedCandidates.length > 0) {
      return this.cachedCandidates;
    }

    const [tickers, premiumIndexList] = await Promise.all([
      this.restClient.getTicker24hr(),
      this.restClient.getPremiumIndex(),
    ]);

    const premiumMap = new Map(premiumIndexList.map((p) => [p.symbol, p]));
    const candidates: ScannerCandidateSummary[] = [];

    for (const ticker of tickers) {
      const spec = specs.get(ticker.symbol);
      if (!spec || spec.status !== 'TRADING') continue;
      if (ticker.quoteVolume < opts.minQuoteVolume24h) continue;
      if (ticker.lastPrice <= 0) continue;

      const premium = premiumMap.get(ticker.symbol);
      const markPrice = premium?.markPrice ?? ticker.lastPrice;
      const fundingRate = premium?.lastFundingRate ?? 0;

      // Update live spec funding data
      spec.fundingRate = fundingRate;
      if (premium?.nextFundingTime) spec.nextFundingTime = premium.nextFundingTime;

      // Estimate tick-floor spread bps before deep orderbook subscription
      const tickFloorBps = (spec.tickSize / markPrice) * 10000;
      if (tickFloorBps > 15) continue; // Skip contracts with coarse tick economics

      const volScore = Math.log10(Math.max(1, ticker.quoteVolume)) * 6;
      const momentumScore = Math.min(25, Math.abs(ticker.priceChangePercent) * 1.4);
      const tickEfficiency = Math.max(0, 15 - tickFloorBps * 2);
      const fundingPenalty = Math.abs(fundingRate) * 10000 > 8 ? -8 : 0;

      const isLowNominal =
        opts.preferLowNominalPrice &&
        (LOW_NOMINAL_PRIORITY_SET.has(ticker.symbol) || markPrice < 1.0);
      const lowNominalBonus = isLowNominal ? 4 : 0;

      const scannerScore = Number(
        Math.max(0, volScore + momentumScore + tickEfficiency + fundingPenalty + lowNominalBonus).toFixed(2)
      );

      candidates.push({
        symbol: ticker.symbol,
        markPrice,
        priceChangePct24h: ticker.priceChangePercent,
        quoteVolume24h: ticker.quoteVolume,
        spreadBps: Number(tickFloorBps.toFixed(2)),
        orderbookImbalance: 0,
        volumeDelta1m: 0,
        fundingRate,
        maxLeverage: spec.maxLeverage,
        scannerScore,
        sparkline: [],
      });
    }

    candidates.sort((a, b) => b.scannerScore - a.scannerScore);
    this.cachedCandidates = candidates.slice(0, opts.maxActiveSymbols);
    this.lastScanAt = Date.now();
    return this.cachedCandidates;
  }
}
