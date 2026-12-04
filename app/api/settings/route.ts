import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { notifyRailwayControl } from '@/lib/server/engine-auth';
import { requireOperatorAuth } from '@/lib/server/operator-auth';

const SettingsPatchSchema = z.object({
  exchange: z.enum(['binance', 'mexc']).optional().default('binance'),
  maxRiskPerTradePct: z.number().min(0.1).max(5).optional(),
  maxDailyLossPct: z.number().min(0.5).max(25).optional(),
  maxOpenPositions: z.number().int().min(1).max(10).optional(),
  maxAggregateExposurePct: z.number().min(20).max(1000).optional(),
  maxLeveragePolicy: z.number().int().min(1).max(125).optional(),
  consecutiveLossLimit: z.number().int().min(1).max(20).optional(),
  cooldownMinutes: z.number().int().min(1).max(240).optional(),
  minMlProbability: z.number().min(0.45).max(0.95).optional(),
  minNetRr: z.number().min(1.0).max(5.0).optional(),
  momentumVolumeRatio: z.number().min(1.0).max(5.0).optional(),
  timeStopSeconds: z.number().int().min(60).max(900).optional(),
  enableMomentumHarvest: z.boolean().optional(),
  enableLiquidityReversal: z.boolean().optional(),
  preferLowNominalPrice: z.boolean().optional(),
});

export async function POST(req: NextRequest) {
  const auth = await requireOperatorAuth(req);
  if (!auth.ok) return auth.response;

  try {
    const body = await req.json();
    const parsed = SettingsPatchSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: 'قيم الإعدادات خارج الحدود المسموحة.' }, { status: 400 });
    }

    const supabase = getSupabaseServiceClient();
    if (!supabase) {
      return NextResponse.json(
        { ok: false, error: 'قاعدة البيانات Supabase غير مهيأة لحفظ الإعدادات.' },
        { status: 503 }
      );
    }

    const d = parsed.data;
    const exchange = d.exchange;
    const dbPatch: Record<string, unknown> = { updated_by: 'dashboard' };
    if (d.maxRiskPerTradePct !== undefined) dbPatch.max_risk_per_trade_pct = d.maxRiskPerTradePct;
    if (d.maxDailyLossPct !== undefined) dbPatch.max_daily_loss_pct = d.maxDailyLossPct;
    if (d.maxOpenPositions !== undefined) dbPatch.max_open_positions = d.maxOpenPositions;
    if (d.maxAggregateExposurePct !== undefined) dbPatch.max_aggregate_exposure_pct = d.maxAggregateExposurePct;
    if (d.maxLeveragePolicy !== undefined) dbPatch.max_leverage_policy = d.maxLeveragePolicy;
    if (d.consecutiveLossLimit !== undefined) dbPatch.consecutive_loss_limit = d.consecutiveLossLimit;
    if (d.cooldownMinutes !== undefined) dbPatch.cooldown_minutes = d.cooldownMinutes;
    if (d.minMlProbability !== undefined) dbPatch.min_ml_probability = d.minMlProbability;
    if (d.minNetRr !== undefined) dbPatch.min_net_rr = d.minNetRr;
    if (d.momentumVolumeRatio !== undefined) dbPatch.momentum_volume_ratio = d.momentumVolumeRatio;
    if (d.timeStopSeconds !== undefined) dbPatch.time_stop_seconds = d.timeStopSeconds;
    if (d.enableMomentumHarvest !== undefined) dbPatch.enable_momentum_harvest = d.enableMomentumHarvest;
    if (d.enableLiquidityReversal !== undefined) dbPatch.enable_liquidity_reversal = d.enableLiquidityReversal;
    if (d.preferLowNominalPrice !== undefined) dbPatch.prefer_low_nominal_price = d.preferLowNominalPrice;

    const scoped = await supabase
      .from('engine_settings')
      .upsert(
        { profile_name: 'default', exchange_id: exchange, ...dbPatch },
        { onConflict: 'exchange_id,profile_name' }
      );

    if (scoped.error) {
      if (exchange === 'binance') {
        const legacy = await supabase
          .from('engine_settings')
          .upsert({ profile_name: 'default', ...dbPatch }, { onConflict: 'profile_name' });
        if (legacy.error) {
          return NextResponse.json({ ok: false, error: legacy.error.message }, { status: 500 });
        }
      } else {
        return NextResponse.json({ ok: false, error: scoped.error.message }, { status: 500 });
      }
    }

    const engineReload = await notifyRailwayControl({ exchange, action: 'RELOAD_SETTINGS' });
    return NextResponse.json({ ok: true, exchange, engineReloaded: engineReload.forwarded });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : 'خطأ في حفظ الإعدادات' },
      { status: 500 }
    );
  }
}
