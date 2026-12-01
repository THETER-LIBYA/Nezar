import { BinanceFuturesRestClient } from '../engine/binance/rest-client';
import { fetchRealHistoricalKlines } from '../engine/data/binance-public-data';
import { buildLabeledSamplesFromCandles, runWalkForwardTraining } from '../engine/ml/trainer';
import { runPaperReplayWalkForward } from '../engine/backtest/backtest-engine';

async function main() {
  const baseUrl = process.env.BINANCE_BASE_URL || 'https://fapi.binance.com';
  const client = new BinanceFuturesRestClient({ baseUrl });
  const symbols = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];

  const perSymbolResults: Array<Record<string, unknown>> = [];
  const combinedSamples = [];

  for (const symbol of symbols) {
    try {
      const [klines, c1h] = await Promise.all([
        fetchRealHistoricalKlines(client, symbol, 1200),
        client.getKlines(symbol, '1h', 72),
      ]);
      const samples = buildLabeledSamplesFromCandles(
        symbol,
        klines.candles1m,
        klines.candles5m,
        klines.candles15m,
        14,
        c1h
      );
      combinedSamples.push(...samples);

      const replay = runPaperReplayWalkForward({
        symbol,
        candles1m: klines.candles1m,
        candles5m: klines.candles5m,
        candles15m: klines.candles15m,
        candles1h: c1h,
        initialEquityUsdt: 1000,
      });

      perSymbolResults.push({
        symbol,
        bars1m: klines.candles1m.length,
        extractedSamples: samples.length,
        oosBacktestWithIntel: {
          trades: replay.oosBacktestWithIntel.totalTrades,
          winRate: replay.oosBacktestWithIntel.winRate,
          profitFactor: replay.oosBacktestWithIntel.profitFactor,
          netPnlUsdt: replay.oosBacktestWithIntel.netPnlUsdt,
          returnPct: replay.oosBacktestWithIntel.returnPct,
          maxDrawdownPct: replay.oosBacktestWithIntel.maxDrawdownPct,
          earlyExitsCount: replay.oosBacktestWithIntel.earlyExitsCount,
          profitProtectionsCount: replay.oosBacktestWithIntel.profitProtectionsCount,
          segments: replay.oosBacktestWithIntel.segments,
        },
        oosBacktestStaticBaseline: {
          trades: replay.oosBacktestBaselineStatic.totalTrades,
          winRate: replay.oosBacktestBaselineStatic.winRate,
          profitFactor: replay.oosBacktestBaselineStatic.profitFactor,
          netPnlUsdt: replay.oosBacktestBaselineStatic.netPnlUsdt,
          maxDrawdownPct: replay.oosBacktestBaselineStatic.maxDrawdownPct,
        },
        trainingOosMetrics: replay.trainingOosMetrics,
        trainingSegments: replay.trainingSegments,
      });
    } catch (err) {
      perSymbolResults.push({
        symbol,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let pooledTraining = null;
  if (combinedSamples.length >= 60) {
    const trainRes = runWalkForwardTraining({
      samples: combinedSamples,
      candidateVersion: `cli-wf-${Date.now()}`,
    });
    pooledTraining = {
      totalSamples: combinedSamples.length,
      foldsCount: trainRes.foldsCount,
      oosMetrics: trainRes.oosMetrics,
      segmentMetrics: trainRes.segmentMetrics,
      driftPsi: trainRes.driftPsi,
      promoted: trainRes.promoted,
    };
  }

  console.log(
    JSON.stringify(
      {
        executedAt: new Date().toISOString(),
        binanceBaseUrl: baseUrl,
        pooledTraining,
        perSymbolResults,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error('Backtest script failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
