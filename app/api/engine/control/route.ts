import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { resolveServerExchangeClient } from '@/lib/server/exchange-resolver';
import {
  buildEngineAuthDiagnosticMessage,
  normalizeEngineSecret,
  normalizeEngineUrl,
} from '@/lib/server/engine-auth';
import { dispatchNotification } from '@/engine/notifications/push-service';
import crypto from 'node:crypto';

const ControlSchema = z.object({
  exchange: z.enum(['binance', 'mexc']).optional().default('binance'),
  action: z.enum(['START_TRADING', 'STOP_TRADING', 'EMERGENCY_STOP', 'CLOSE_POSITION', 'RUN_TRAINING']),
  symbol: z.string().optional(),
});

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const parsed = ControlSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: 'إجراء غير صالح.' }, { status: 400 });
    }

    const { exchange, action, symbol } = parsed.data;
    const exchangeLabel = exchange === 'mexc' ? 'MEXC' : 'Binance';
    const supabase = getSupabaseServiceClient();
    const { client } = await resolveServerExchangeClient(exchange);

    // Verify Exchange credentials & trading permissions BEFORE allowing live START_TRADING
    if (action === 'START_TRADING') {
      if (!client.hasCredentials()) {
        return NextResponse.json(
          { ok: false, exchange, error: `لا يمكن تشغيل التداول الحقيقي قبل ربط مفاتيح ${exchangeLabel} API.` },
          { status: 400 }
        );
      }
      const perm = await client.verifyCredentialsAndPermissions();
      if (!perm.valid || !perm.canTrade || perm.canWithdraw) {
        return NextResponse.json(
          {
            ok: false,
            exchange,
            error:
              perm.error ??
              (perm.canWithdraw
                ? 'مرفوض أمنياً: صلاحية السحب (enableWithdrawals) مفعّلة على المفتاح.'
                : `صلاحية التداول على ${exchangeLabel} Futures غير مفعّلة أو قيد الصيانة.`),
            failedPermission: perm.failedPermission ?? null,
          },
          { status: 403 }
        );
      }
    }

    // Handle direct position market close if requested
    if (action === 'CLOSE_POSITION' && symbol) {
      if (!client.hasCredentials()) {
        return NextResponse.json({ ok: false, exchange, error: `مفاتيح ${exchangeLabel} غير مهيأة.` }, { status: 400 });
      }
      const positions = await client.getPositionRisk(symbol);
      const target = positions.find((p) => p.symbol === symbol && p.quantity > 0);
      if (!target) {
        return NextResponse.json({ ok: false, exchange, error: `لا يوجد مركز مفتوح على ${symbol}.` }, { status: 404 });
      }
      await client.cancelAllOpenOrders(symbol);
      const closeSide = target.direction === 'LONG' ? 'SELL' : 'BUY';
      const resp = await client.placeOrder({
        symbol,
        side: closeSide,
        type: 'MARKET',
        quantity: String(target.quantity),
        reduceOnly: true,
        direction: target.direction,
        contractSize: target.contractSize ?? 1,
        newClientOrderId: `NQS_${crypto.randomBytes(6).toString('hex')}_UCLS`,
      });
      await dispatchNotification({
        eventType: 'TRADE_EXIT',
        severity: 'INFO',
        title: `[${exchangeLabel}] إغلاق يدوي لصفقة ${symbol}`,
        body: `تم إرسال أمر الإغلاق الفوري (${resp.status}).`,
      });
      return NextResponse.json({ ok: true, exchange, order: resp });
    }

    // Forward to Railway Multi-Exchange Supervisor for ONLY the target exchange
    const engineUrl = normalizeEngineUrl(process.env.ENGINE_URL);
    const engineApiKey = normalizeEngineSecret(process.env.ENGINE_API_KEY);
    let engineForwarded = false;
    let engineAuthError = false;
    let engineWarning: string | undefined;
    let engineState: string | undefined;
    let engineReadiness: unknown;

    if (engineUrl) {
      try {
        const resp = await fetch(`${engineUrl}/control`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(engineApiKey ? { Authorization: `Bearer ${engineApiKey}` } : {}),
          },
          body: JSON.stringify({ exchange, action }),
          signal: AbortSignal.timeout(action === 'RUN_TRAINING' ? 15_000 : 5000),
        });
        const engineJson = (await resp.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          state?: string;
          readiness?: unknown;
        };
        engineForwarded = resp.ok;
        engineState = engineJson.state;
        engineReadiness = engineJson.readiness;

        if (!resp.ok) {
          const isAuthFailure =
            resp.status === 401 ||
            (resp.status === 403 && engineJson.error?.toLowerCase() === 'unauthorized');
          if (isAuthFailure) {
            engineAuthError = true;
            engineWarning = buildEngineAuthDiagnosticMessage(Boolean(engineApiKey));
          }
          if (action === 'START_TRADING') {
            return NextResponse.json(
              {
                ok: false,
                exchange,
                error:
                  engineWarning ??
                  engineJson.error ??
                  'المحرك الخلفي غير جاهز للتداول الحقيقي بعد.',
                engineAuthError,
                state: engineState,
                readiness: engineReadiness,
              },
              { status: isAuthFailure ? 401 : resp.status || 409 }
            );
          }
        }
      } catch {
        engineForwarded = false;
      }
    }

    if (action === 'RUN_TRAINING') {
      return NextResponse.json({
        ok: engineForwarded,
        exchange,
        action,
        engineForwarded,
        state: engineState,
      });
    }

    // Fail-safe: if EMERGENCY_STOP and Railway engine didn't handle it, close open positions on that exchange directly
    let emergencyClosedCount = 0;
    if (action === 'EMERGENCY_STOP' && !engineForwarded && client.hasCredentials()) {
      const openPos = await client.getPositionRisk();
      for (const pos of openPos) {
        if (pos.quantity <= 0) continue;
        await client.cancelAllOpenOrders(pos.symbol).catch(() => undefined);
        await client.placeOrder({
          symbol: pos.symbol,
          side: pos.direction === 'LONG' ? 'SELL' : 'BUY',
          type: 'MARKET',
          quantity: String(pos.quantity),
          reduceOnly: true,
          direction: pos.direction,
          contractSize: pos.contractSize ?? 1,
          newClientOrderId: `NQS_${crypto.randomBytes(6).toString('hex')}_EMRG`,
        });
        emergencyClosedCount++;
      }
    }

    // Persist desired state in Supabase engine_settings scoped to exchange_id
    if (supabase) {
      const updates =
        action === 'START_TRADING'
          ? { trading_enabled: true, emergency_stop: false, updated_by: 'dashboard' }
          : action === 'STOP_TRADING'
            ? { trading_enabled: false, updated_by: 'dashboard' }
            : { trading_enabled: false, emergency_stop: true, updated_by: 'dashboard' };

      const scopedUpd = await supabase.from('engine_settings').update(updates).eq('exchange_id', exchange);
      if (scopedUpd.error && exchange === 'binance') {
        await supabase.from('engine_settings').update(updates).eq('profile_name', 'default');
      }

      if (action === 'EMERGENCY_STOP') {
        await supabase.from('risk_events').insert({
          exchange_id: exchange,
          severity: 'HALT',
          event_type: 'EMERGENCY_STOP',
          message: `[${exchangeLabel}] تم تفعيل الإيقاف الطارئ من لوحة التحكم (تم إغلاق ${emergencyClosedCount} صفقة مباشرة).`,
        });
        await dispatchNotification({
          eventType: 'ENGINE_STOPPED',
          severity: 'ERROR',
          title: `[${exchangeLabel}] تفعيل الإيقاف الطارئ`,
          body: `تم إيقاف محرك ${exchangeLabel} وإلغاء التداول التلقائي فوراً.`,
        });
      }
    }

    return NextResponse.json({
      ok: true,
      exchange,
      exchangeId: exchange,
      action,
      engineForwarded,
      engineAuthError,
      warning: engineWarning,
      state: engineState,
      readiness: engineReadiness,
      emergencyClosedCount,
      tradingEnabled: action === 'START_TRADING',
      emergencyStop: action === 'EMERGENCY_STOP',
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : 'فشل تنفيذ أمر التحكم' },
      { status: 500 }
    );
  }
}
