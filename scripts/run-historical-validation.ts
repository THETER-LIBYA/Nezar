import {
  downloadBinancePublicVisionKlines,
} from '../engine/data/binance-public-data';
import { CANONICAL_ENGINE_SETTINGS } from '../engine/config/defaults';
import {
  runHistoricalBacktest,
  type BacktestTradeRecord,
  type HistoricalBacktestReport,
} from '../engine/backtest/backtest-engine';
import { GradientBoostedClassifier } from '../engine/ml/gbdt';
import { buildLabeledSamplesFromCandles, runWalkForwardTraining } from '../engine/ml/trainer';
import type { Candle } from '../engine/types';

function formatUtcDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function getRecentCompletedUtcDates(days: number): string[] {
  const dates: string[] = [];
  const now = new Date();
  for (let offset = days; offset >= 1; offset--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - offset));
    dates.push(formatUtcDate(d));
  }
  return dates;
}

async function downloadIntervalChunked(
  symbol: string,
  interval: '1m' | '5m' | '15m' | '1h',
  dates: string[],
  concurrency = 5
): Promise<{ candles: Candle[]; missingDates: string[] }> {
  const all: Candle[] = [];
  const missingDates: string[] = [];

  for (let i = 0; i < dates.length; i += concurrency) {
    const batch = dates.slice(i, i + concurrency);
    const results = await Promise.allSettled(
      batch.map(async (dateStr) => ({
        dateStr,
        rows: await downloadBinancePublicVisionKlines(symbol, interval, dateStr),
      }))
    );
    for (let j = 0; j < results.length; j++) {
      const r = results[j];
      if (r.status === 'fulfilled') {
        all.push(...r.value.rows);
      } else {
        missingDates.push(batch[j]);
      }
    }
  }

  all.sort((a, b) => a.openTime - b.openTime);
  // Deduplicate by openTime
  const deduped: Candle[] = [];
  for (const c of all) {
    if (deduped.length === 0 || deduped[deduped.length - 1].openTime !== c.openTime) {
      deduped.push(c);
    }
  }
  return { candles: deduped, missingDates };
}

function count1mGaps(candles1m: Candle[]): number {
  let gaps = 0;
  for (let i = 1; i < candles1m.length; i++) {
    if (candles1m[i].openTime - candles1m[i - 1].openTime > 60_000) {
      gaps += 1;
    }
  }
  return gaps;
}

function summarizeTrades(trades: BacktestTradeRecord[], initialEquity = 1000) {
  const wins = trades.filter((t) => t.netPnl > 0);
  const losses = trades.filter((t) => t.netPnl <= 0);
  const grossWin = wins.reduce((s, t) => s + t.netPnl, 0);
  const grossLoss = losses.reduce((s, t) => s + Math.abs(t.netPnl), 0);
  const netPnl = trades.reduce((s, t) => s + t.netPnl, 0);
  const fees = trades.reduce((s, t) => s + t.feesPaid, 0);
  const slipSpread = trades.reduce((s, t) => s + t.slippageAndSpreadCost, 0);
  const funding = trades.reduce((s, t) => s + t.fundingPaid, 0);
  const avgR = trades.length > 0 ? trades.reduce((s, t) => s + t.realizedR, 0) / trades.length : 0;
  const avgDurationSec =
    trades.length > 0 ? Math.round(trades.reduce((s, t) => s + t.durationSec, 0) / trades.length) : 0;
  const timeStops = trades.filter((t) => t.exitReason === 'TIME_STOP').length;

  let eq = initialEquity;
  let peak = initialEquity;
  let maxDd = 0;
  for (const t of [...trades].sort((a, b) => a.exitTime - b.exitTime)) {
    eq += t.netPnl;
    peak = Math.max(peak, eq);
    if (peak > 0) {
      maxDd = Math.max(maxDd, ((peak - eq) / peak) * 100);
    }
  }

  return {
    trades: trades.length,
    wins: wins.length,
    winRate: trades.length > 0 ? Number((wins.length / trades.length).toFixed(4)) : 0,
    profitFactor: grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(3)) : grossWin > 0 ? 5 : 0,
    expectancyUsdt: trades.length > 0 ? Number((netPnl / trades.length).toFixed(4)) : 0,
    avgWinUsdt: wins.length > 0 ? Number((grossWin / wins.length).toFixed(4)) : 0,
    avgLossUsdt: losses.length > 0 ? Number((grossLoss / losses.length).toFixed(4)) : 0,
    avgR: Number(avgR.toFixed(3)),
    avgDurationSec,
    timeStopCount: timeStops,
    maxDrawdownPct: Number(maxDd.toFixed(2)),
    totalFeesPaid: Number(fees.toFixed(4)),
    totalSlippageAndSpreadCost: Number(slipSpread.toFixed(4)),
    totalFundingPaid: Number(funding.toFixed(4)),
    netPnlUsdt: Number(netPnl.toFixed(4)),
    returnPct: Number(((netPnl / initialEquity) * 100).toFixed(2)),
  };
}

function compactReport(rep: HistoricalBacktestReport) {
  return {
    symbol: rep.symbol,
    candlesEvaluated: rep.candlesEvaluated,
    periodStartIso: rep.periodStart ? new Date(rep.periodStart).toISOString() : null,
    periodEndIso: rep.periodEnd ? new Date(rep.periodEnd).toISOString() : null,
    totalTrades: rep.totalTrades,
    winRate: rep.winRate,
    profitFactor: rep.profitFactor,
    expectancyUsdt: rep.expectancyUsdt,
    avgWinUsdt: rep.avgWinUsdt,
    avgLossUsdt: rep.avgLossUsdt,
    avgDurationSec: rep.avgDurationSec,
    timeStopCount: rep.timeStopCount,
    avgR: rep.avgR,
    maxDrawdownPct: rep.maxDrawdownPct,
    totalFeesPaid: rep.totalFeesPaid,
    totalSlippageAndSpreadCost: rep.totalSlippageAndSpreadCost,
    totalFundingPaid: rep.totalFundingPaid,
    netPnlUsdt: rep.netPnlUsdt,
    returnPct: rep.returnPct,
    earlyExitsCount: rep.earlyExitsCount,
    profitProtectionsCount: rep.profitProtectionsCount,
    segments: rep.segments,
    regimeSegments: rep.regimeSegments,
  };
}

async function main() {
  const startedAt = Date.now();
  const days = Math.max(14, Math.min(30, Number(process.env.VALIDATION_DAYS || 14)));
  const symbols = (process.env.VALIDATION_SYMBOLS || 'BTCUSDT,ETHUSDT,SOLUSDT')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  const dates = getRecentCompletedUtcDates(days);

  let peakRssMb = process.memoryUsage().rss / (1024 * 1024);
  const trackMemory = () => {
    const rss = process.memoryUsage().rss / (1024 * 1024);
    if (rss > peakRssMb) peakRssMb = rss;
  };

  const perSymbol: Array<Record<string, unknown>> = [];
  const allOosCombinedIntelTrades: BacktestTradeRecord[] = [];
  const allOosCombinedBaselineTrades: BacktestTradeRecord[] = [];
  const allOosMomentumIntelTrades: BacktestTradeRecord[] = [];
  const allOosReversalIntelTrades: BacktestTradeRecord[] = [];

  for (const symbol of symbols) {
    console.error(`[validation] Downloading ${days} UTC days for ${symbol} from data.binance.vision...`);
    const [d1m, d5m, d15m, d1h] = await Promise.all([
      downloadIntervalChunked(symbol, '1m', dates, 5),
      downloadIntervalChunked(symbol, '5m', dates, 5),
      downloadIntervalChunked(symbol, '15m', dates, 5),
      downloadIntervalChunked(symbol, '1h', dates, 5),
    ]);
    trackMemory();

    if (d1m.candles.length < 500) {
      perSymbol.push({
        symbol,
        error: `Insufficient 1m candles downloaded (${d1m.candles.length})`,
        missingDates1m: d1m.missingDates,
      });
      continue;
    }

    const gaps1m = count1mGaps(d1m.candles);
    const splitIdx = Math.floor(d1m.candles.length * 0.55);
    const splitCloseTime = d1m.candles[splitIdx].closeTime;

    const train1m = d1m.candles.slice(0, splitIdx);
    const train5m = d5m.candles.filter((c) => c.closeTime <= splitCloseTime);
    const train15m = d15m.candles.filter((c) => c.closeTime <= splitCloseTime);
    const train1h = d1h.candles.filter((c) => c.closeTime <= splitCloseTime);

    const trainSamples = buildLabeledSamplesFromCandles(symbol, train1m, train5m, train15m, 14, train1h);
    trackMemory();

    let classifier: GradientBoostedClassifier | null = null;
    let trainMetrics = null;
    let trainSegments = null;
    let modelVersion = 'untrained';

    if (trainSamples.length >= 60) {
      const trainRes = runWalkForwardTraining({
        samples: trainSamples,
        candidateVersion: `wf-val-${symbol.toLowerCase()}`,
      });
      classifier = new GradientBoostedClassifier(trainRes.artifact);
      trainMetrics = trainRes.oosMetrics;
      trainSegments = trainRes.segmentMetrics;
      modelVersion = trainRes.version;
    }
    trackMemory();

    const oos1m = d1m.candles.slice(Math.max(0, splitIdx - 60));

    // 1. Combined Strategies: With PositionIntelligence & Profit Protect vs Static Baseline
    const combinedIntel = runHistoricalBacktest({
      symbol,
      candles1m: oos1m,
      candles5m: d5m.candles,
      candles15m: d15m.candles,
      candles1h: d1h.candles,
      classifier,
      initialEquityUsdt: 1000,
      useAdaptivePositionIntel: true,
    });

    const combinedBaseline = runHistoricalBacktest({
      symbol,
      candles1m: oos1m,
      candles5m: d5m.candles,
      candles15m: d15m.candles,
      candles1h: d1h.candles,
      classifier,
      initialEquityUsdt: 1000,
      useAdaptivePositionIntel: false,
    });

    // 2. MOMENTUM_HARVEST Isolated (With Intel vs Baseline)
    const momentumIntel = runHistoricalBacktest({
      symbol,
      candles1m: oos1m,
      candles5m: d5m.candles,
      candles15m: d15m.candles,
      candles1h: d1h.candles,
      classifier,
      settings: { enableMomentumHarvest: true, enableLiquidityReversal: false },
      initialEquityUsdt: 1000,
      useAdaptivePositionIntel: true,
    });

    const momentumBaseline = runHistoricalBacktest({
      symbol,
      candles1m: oos1m,
      candles5m: d5m.candles,
      candles15m: d15m.candles,
      candles1h: d1h.candles,
      classifier,
      settings: { enableMomentumHarvest: true, enableLiquidityReversal: false },
      initialEquityUsdt: 1000,
      useAdaptivePositionIntel: false,
    });

    // 3. LIQUIDITY_REVERSAL Isolated (With Intel vs Baseline)
    const reversalIntel = runHistoricalBacktest({
      symbol,
      candles1m: oos1m,
      candles5m: d5m.candles,
      candles15m: d15m.candles,
      candles1h: d1h.candles,
      classifier,
      settings: { enableMomentumHarvest: false, enableLiquidityReversal: true },
      initialEquityUsdt: 1000,
      useAdaptivePositionIntel: true,
    });

    const reversalBaseline = runHistoricalBacktest({
      symbol,
      candles1m: oos1m,
      candles5m: d5m.candles,
      candles15m: d15m.candles,
      candles1h: d1h.candles,
      classifier,
      settings: { enableMomentumHarvest: false, enableLiquidityReversal: true },
      initialEquityUsdt: 1000,
      useAdaptivePositionIntel: false,
    });

    trackMemory();

    // Strictly retain only trades opened after train splitCloseTime
    const filterOos = (arr: BacktestTradeRecord[]) => arr.filter((t) => t.entryTime > splitCloseTime);
    const oosCombinedIntel = filterOos(combinedIntel.trades);
    const oosCombinedBase = filterOos(combinedBaseline.trades);
    const oosMomIntel = filterOos(momentumIntel.trades);
    const oosRevIntel = filterOos(reversalIntel.trades);

    allOosCombinedIntelTrades.push(...oosCombinedIntel);
    allOosCombinedBaselineTrades.push(...oosCombinedBase);
    allOosMomentumIntelTrades.push(...oosMomIntel);
    allOosReversalIntelTrades.push(...oosRevIntel);

    // Split OOS trades into Period 1 (first half) vs Period 2 (second half)
    const oosMidTs = splitCloseTime + Math.floor((d1m.candles[d1m.candles.length - 1].closeTime - splitCloseTime) / 2);

    perSymbol.push({
      symbol,
      dataStats: {
        daysRequested: days,
        dateRange: `${dates[0]} .. ${dates[dates.length - 1]}`,
        missingDates1m: d1m.missingDates,
        candles1m: d1m.candles.length,
        candles5m: d5m.candles.length,
        candles15m: d15m.candles.length,
        candles1h: d1h.candles.length,
        gaps1mCount: gaps1m,
        trainPeriodEnd: new Date(splitCloseTime).toISOString(),
        oosPeriodEnd: new Date(d1m.candles[d1m.candles.length - 1].closeTime).toISOString(),
      },
      trainingPhase: {
        trainSamplesCount: trainSamples.length,
        modelVersion,
        walkForwardOosMetrics: trainMetrics,
        walkForwardSegments: trainSegments,
      },
      oosCombinedWithIntel: compactReport(combinedIntel),
      oosCombinedStaticBaseline: compactReport(combinedBaseline),
      oosMomentumHarvestWithIntel: compactReport(momentumIntel),
      oosMomentumHarvestStaticBaseline: compactReport(momentumBaseline),
      oosLiquidityReversalWithIntel: compactReport(reversalIntel),
      oosLiquidityReversalStaticBaseline: compactReport(reversalBaseline),
      oosPeriodSplit: {
        firstHalf: summarizeTrades(oosCombinedIntel.filter((t) => t.entryTime <= oosMidTs)),
        secondHalf: summarizeTrades(oosCombinedIntel.filter((t) => t.entryTime > oosMidTs)),
      },
    });
  }

  // Pooled OOS aggregations across all symbols
  const pooledRegimeGroups: Record<string, ReturnType<typeof summarizeTrades>> = {};
  const regimeNames = Array.from(new Set(allOosCombinedIntelTrades.map((t) => t.marketRegime ?? 'UNKNOWN')));
  for (const reg of regimeNames) {
    pooledRegimeGroups[reg] = summarizeTrades(
      allOosCombinedIntelTrades.filter((t) => (t.marketRegime ?? 'UNKNOWN') === reg)
    );
  }

  const output = {
    executedAt: new Date().toISOString(),
    runtimeMs: Date.now() - startedAt,
    peakRssMb: Number(peakRssMb.toFixed(2)),
    canonicalSettings: {
      minMlProbability: CANONICAL_ENGINE_SETTINGS.minMlProbability,
      maxRiskPerTradePct: CANONICAL_ENGINE_SETTINGS.maxRiskPerTradePct,
      minNetRr: CANONICAL_ENGINE_SETTINGS.minNetRr,
      timeStopSeconds: CANONICAL_ENGINE_SETTINGS.timeStopSeconds,
      momentumVolumeRatio: CANONICAL_ENGINE_SETTINGS.momentumVolumeRatio,
    },
    dataFidelityDisclosure: {
      dataSource: 'HISTORICAL_CANDLE_PROXY',
      archiveSource: 'https://data.binance.vision (USD-M Futures daily klines)',
      limitations: [
        'Historical klines contain OHLCV and taker-buy volume only; live L2 Order Book depth, bid/ask walls, and sudden liquidity removal are NOT archived in daily kline ZIPs (explicitly set to 0).',
        'Spread (1.8 bps) and baseline slippage (1.2 bps) + commission rates (maker 2 bps / taker 5 bps) and conservative intra-bar SL-first ordering are explicitly modeled.',
      ],
    },
    pooledOutOfSampleSummary: {
      combinedWithPositionIntel: summarizeTrades(allOosCombinedIntelTrades, 1000 * symbols.length),
      combinedStaticBaseline: summarizeTrades(allOosCombinedBaselineTrades, 1000 * symbols.length),
      momentumHarvestIsolatedWithIntel: summarizeTrades(allOosMomentumIntelTrades, 1000 * symbols.length),
      liquidityReversalIsolatedWithIntel: summarizeTrades(allOosReversalIntelTrades, 1000 * symbols.length),
      byDirection: {
        LONG: summarizeTrades(allOosCombinedIntelTrades.filter((t) => t.direction === 'LONG')),
        SHORT: summarizeTrades(allOosCombinedIntelTrades.filter((t) => t.direction === 'SHORT')),
      },
      byMarketRegime: pooledRegimeGroups,
    },
    perSymbol,
  };

  console.log(JSON.stringify(output, null, 2));
}

main().catch((err) => {
  console.error('[validation] Failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
