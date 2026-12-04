import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { resolveServerExchangeClient } from '@/lib/server/exchange-resolver';
import { notifyRailwayControl } from '@/lib/server/engine-auth';
import { requireOperatorAuth } from '@/lib/server/operator-auth';
import { fetchRealHistoricalKlines } from '@/engine/data/binance-public-data';
import { runHistoricalBacktest, runPaperReplayWalkForward } from '@/engine/backtest/backtest-engine';
import { GradientBoostedClassifier } from '@/engine/ml/gbdt';
import {
  buildLabeledSamplesFromCandles,
  buildLabeledSamplesFromRealTrades,
  runWalkForwardTraining,
} from '@/engine/ml/trainer';

const MLActionSchema = z.object({
  exchange: z.enum(['binance', 'mexc']).optional().default('binance'),
  action: z.enum(['TRAIN_WALK_FORWARD', 'ROLLBACK', 'PAPER_REPLAY_BACKTEST']),
  symbols: z.array(z.string()).optional(),
  targetVersion: z.string().optional(),
  bars1m: z.number().int().min(200).max(4500).optional(),
});

export async function POST(req: NextRequest) {
  const auth = await requireOperatorAuth(req);
  if (!auth.ok) return auth.response;

  try {
    const body = await req.json();
    const parsed = MLActionSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: 'طلب غير صالح.' }, { status: 400 });
    }

    const exchange = parsed.data.exchange;
    const supabase = getSupabaseServiceClient();

    if (parsed.data.action === 'ROLLBACK') {
      if (!supabase || !parsed.data.targetVersion) {
        return NextResponse.json(
          { ok: false, error: 'يتطلب التراجع عن النموذج تهيئة Supabase وتحديد النسخة.' },
          { status: 400 }
        );
      }
      await supabase
        .from('ml_models')
        .update({ is_active: false })
        .eq('exchange_id', exchange)
        .neq('version', parsed.data.targetVersion);
      const { error } = await supabase
        .from('ml_models')
        .update({ is_active: true, promoted_at: new Date().toISOString() })
        .eq('exchange_id', exchange)
        .eq('version', parsed.data.targetVersion);

      if (error) {
        return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
      }
      const reload = await notifyRailwayControl({ exchange, action: 'RELOAD_MODEL' });
      return NextResponse.json({
        ok: true,
        exchange,
        activeVersion: parsed.data.targetVersion,
        engineReloaded: reload.forwarded,
      });
    }

    const { client } = await resolveServerExchangeClient(exchange);
    const defaultSymbols = exchange === 'mexc' ? ['BTC_USDT', 'ETH_USDT'] : ['BTCUSDT', 'ETHUSDT'];
    const symbols = parsed.data.symbols?.length ? parsed.data.symbols.slice(0, 4) : defaultSymbols;

    if (parsed.data.action === 'PAPER_REPLAY_BACKTEST') {
      const sym = symbols[0] ?? defaultSymbols[0];
      const bars1m = parsed.data.bars1m ?? 1000;
      const [klines, c1h] = await Promise.all([
        fetchRealHistoricalKlines(client, sym, bars1m),
        client.getKlines(sym, '1h', Math.ceil(bars1m / 60) + 48),
      ]);

      let activeClassifier: GradientBoostedClassifier | null = null;
      if (supabase) {
        const { data: activeRow } = await supabase
          .from('ml_models')
          .select('artifact')
          .eq('exchange_id', exchange)
          .eq('is_active', true)
          .limit(1)
          .maybeSingle();
        if (activeRow?.artifact) {
          activeClassifier = new GradientBoostedClassifier(activeRow.artifact);
        }
      }

      const replayReport =
        klines.candles1m.length >= 240
          ? runPaperReplayWalkForward({
              symbol: sym,
              candles1m: klines.candles1m,
              candles5m: klines.candles5m,
              candles15m: klines.candles15m,
              candles1h: c1h,
              initialEquityUsdt: 1000,
            })
          : null;

      const activeModelReplay = activeClassifier
        ? runHistoricalBacktest({
            symbol: sym,
            candles1m: klines.candles1m,
            candles5m: klines.candles5m,
            candles15m: klines.candles15m,
            candles1h: c1h,
            classifier: activeClassifier,
            initialEquityUsdt: 1000,
            useAdaptivePositionIntel: true,
          })
        : null;

      return NextResponse.json({
        ok: true,
        exchange,
        symbol: sym,
        candles1mCount: klines.candles1m.length,
        replayReport,
        activeModelReplay,
      });
    }

    // TRAIN_WALK_FORWARD on exchange historical candles + isolated Real/Paper Trade Feedback
    const allSamples = [];
    const trainBars1m = parsed.data.bars1m ?? 3000;
    for (const sym of symbols) {
      const [klines, c1h] = await Promise.all([
        fetchRealHistoricalKlines(client, sym, trainBars1m),
        client.getKlines(sym, '1h', 120),
      ]);
      const samples = buildLabeledSamplesFromCandles(
        sym,
        klines.candles1m,
        klines.candles5m,
        klines.candles15m,
        14,
        c1h
      );
      allSamples.push(...samples);
    }

    let realTradeSamplesCount = 0;
    if (supabase) {
      const { data: realFeatureRows } = await supabase
        .from('ml_features')
        .select('symbol, candle_close_time, strategy, direction, features, label, realized_r, early_exit_reason')
        .eq('exchange_id', exchange)
        .not('label', 'is', null)
        .order('candle_close_time', { ascending: true })
        .limit(500);
      if (realFeatureRows && realFeatureRows.length > 0) {
        const realSamples = buildLabeledSamplesFromRealTrades(realFeatureRows);
        realTradeSamplesCount = realSamples.length;
        allSamples.push(...realSamples);
      }
    }

    if (allSamples.length < 60) {
      return NextResponse.json(
        {
          ok: false,
          exchange,
          error: `عدد العينات المستخرجة (${allSamples.length}) أقل من الحد الأدنى المطلوب للتحقق الزمني (60 عينة).`,
        },
        { status: 400 }
      );
    }

    let championMetrics = null;
    let prevVersion: string | null = null;
    if (supabase) {
      const { data: champ } = await supabase
        .from('ml_models')
        .select('*')
        .eq('exchange_id', exchange)
        .eq('is_active', true)
        .limit(1)
        .maybeSingle();

      if (champ) {
        prevVersion = champ.version;
        championMetrics = {
          accuracy: Number(champ.accuracy),
          precision: Number(champ.precision_score),
          recall: Number(champ.recall_score),
          f1: Number(champ.f1_score),
          rocAuc: Number(champ.roc_auc),
          brierScore: Number(champ.brier_score),
          eceCalibration: Number(champ.ece_calibration),
          oosProfitFactor: Number(champ.oos_profit_factor),
          oosExpectedValue: Number(champ.oos_expected_value),
          maxDrawdownPct: 0,
        };
      }
    }

    const version = `${exchange}-gbdt-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;
    const result = runWalkForwardTraining({
      samples: allSamples,
      candidateVersion: version,
      championMetrics,
    });

    if (supabase) {
      await supabase.from('ml_models').insert({
        exchange_id: exchange,
        version: result.version,
        algorithm: 'GBDT_PLATT_CALIBRATED',
        is_active: result.promoted,
        is_champion: result.promoted,
        accuracy: result.oosMetrics.accuracy,
        precision_score: result.oosMetrics.precision,
        recall_score: result.oosMetrics.recall,
        f1_score: result.oosMetrics.f1,
        roc_auc: result.oosMetrics.rocAuc,
        brier_score: result.oosMetrics.brierScore,
        ece_calibration: result.oosMetrics.eceCalibration,
        oos_profit_factor: result.oosMetrics.oosProfitFactor,
        oos_expected_value: result.oosMetrics.oosExpectedValue,
        drift_psi: result.driftPsi,
        artifact: result.artifact,
        promoted_at: result.promoted ? new Date().toISOString() : null,
      });

      if (result.promoted) {
        await supabase
          .from('ml_models')
          .update({ is_active: false })
          .eq('exchange_id', exchange)
          .neq('version', result.version);
      }

      await supabase.from('ml_training_runs').insert({
        exchange_id: exchange,
        candidate_version: result.version,
        previous_champion_version: prevVersion,
        folds_count: result.foldsCount,
        metrics: result.oosMetrics,
        segment_metrics: result.segmentMetrics,
        promoted: result.promoted,
        decision_reason: result.decisionReason,
        completed_at: new Date().toISOString(),
      });
    }

    let engineReloaded = false;
    if (supabase && result.promoted) {
      const reload = await notifyRailwayControl({ exchange, action: 'RELOAD_MODEL' });
      engineReloaded = reload.forwarded;
    }

    return NextResponse.json({
      ok: true,
      exchange,
      version: result.version,
      samplesCount: allSamples.length,
      realTradeSamplesCount,
      foldsCount: result.foldsCount,
      oosMetrics: result.oosMetrics,
      segmentMetrics: result.segmentMetrics,
      driftPsi: result.driftPsi,
      leakageCheckPassed: result.leakageCheckPassed,
      lookaheadCheckPassed: result.lookaheadCheckPassed,
      promoted: result.promoted,
      decisionReason: result.decisionReason,
      persistedToSupabase: Boolean(supabase),
      engineReloaded,
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : 'فشل تدريب نموذج التعلم الآلي' },
      { status: 500 }
    );
  }
}
