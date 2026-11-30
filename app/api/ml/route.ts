import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { resolveServerBinanceClient } from '@/lib/server/binance-resolver';
import { fetchRealHistoricalKlines } from '@/engine/data/binance-public-data';
import { buildLabeledSamplesFromCandles, runWalkForwardTraining } from '@/engine/ml/trainer';

const MLActionSchema = z.object({
  action: z.enum(['TRAIN_WALK_FORWARD', 'ROLLBACK']),
  symbols: z.array(z.string()).optional(),
  targetVersion: z.string().optional(),
});

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const parsed = MLActionSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: 'طلب غير صالح.' }, { status: 400 });
    }

    const supabase = getSupabaseServiceClient();

    if (parsed.data.action === 'ROLLBACK') {
      if (!supabase || !parsed.data.targetVersion) {
        return NextResponse.json(
          { ok: false, error: 'يتطلب التراجع عن النموذج تهيئة Supabase وتحديد النسخة.' },
          { status: 400 }
        );
      }
      await supabase.from('ml_models').update({ is_active: false }).neq('version', parsed.data.targetVersion);
      const { error } = await supabase
        .from('ml_models')
        .update({ is_active: true, promoted_at: new Date().toISOString() })
        .eq('version', parsed.data.targetVersion);

      if (error) {
        return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
      }
      return NextResponse.json({ ok: true, activeVersion: parsed.data.targetVersion });
    }

    // TRAIN_WALK_FORWARD on real Binance USD-M Futures historical candles
    const { client } = await resolveServerBinanceClient();
    const symbols = parsed.data.symbols?.length ? parsed.data.symbols.slice(0, 3) : ['BTCUSDT', 'ETHUSDT'];

    const allSamples = [];
    for (const sym of symbols) {
      const klines = await fetchRealHistoricalKlines(client, sym, 600);
      const samples = buildLabeledSamplesFromCandles(
        sym,
        klines.candles1m,
        klines.candles5m,
        klines.candles15m
      );
      allSamples.push(...samples);
    }

    if (allSamples.length < 60) {
      return NextResponse.json(
        {
          ok: false,
          error: `عدد العينات المستخرجة (${allSamples.length}) أقل من الحد الأدنى المطلوب للتحقق الزمني (60 عينة).`,
        },
        { status: 400 }
      );
    }

    // Fetch current champion metrics if any
    let championMetrics = null;
    let prevVersion: string | null = null;
    if (supabase) {
      const { data: champ } = await supabase
        .from('ml_models')
        .select('*')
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

    const version = `gbdt-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;
    const result = runWalkForwardTraining({
      samples: allSamples,
      candidateVersion: version,
      championMetrics,
    });

    if (supabase) {
      await supabase.from('ml_models').insert({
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
        await supabase.from('ml_models').update({ is_active: false }).neq('version', result.version);
      }

      await supabase.from('ml_training_runs').insert({
        candidate_version: result.version,
        previous_champion_version: prevVersion,
        folds_count: result.foldsCount,
        metrics: result.oosMetrics,
        promoted: result.promoted,
        decision_reason: result.decisionReason,
        completed_at: new Date().toISOString(),
      });
    }

    return NextResponse.json({
      ok: true,
      version: result.version,
      samplesCount: allSamples.length,
      foldsCount: result.foldsCount,
      oosMetrics: result.oosMetrics,
      driftPsi: result.driftPsi,
      leakageCheckPassed: result.leakageCheckPassed,
      lookaheadCheckPassed: result.lookaheadCheckPassed,
      promoted: result.promoted,
      decisionReason: result.decisionReason,
      persistedToSupabase: Boolean(supabase),
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : 'فشل تدريب نموذج التعلم الآلي' },
      { status: 500 }
    );
  }
}
