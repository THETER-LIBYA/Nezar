import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { resolveServerExchangeClient } from '@/lib/server/exchange-resolver';
import {
  buildEngineAuthDiagnosticMessage,
  normalizeEngineSecret,
  normalizeEngineUrl,
  notifyRailwayControl,
} from '@/lib/server/engine-auth';
import { requireOperatorAuth } from '@/lib/server/operator-auth';
import { floorToStep, formatByStep } from '@/engine/binance/filters';
import { dispatchNotification } from '@/engine/notifications/push-service';
import crypto from 'node:crypto';

const ControlSchema = z.object({
  exchange: z.enum(['binance', 'mexc']).optional().default('binance'),
  action: z.enum(['START_TRADING', 'STOP_TRADING', 'EMERGENCY_STOP', 'CLOSE_POSITION', 'RUN_TRAINING']),
  symbol: z.string().optional(),
});

export async function POST(req: NextRequest) {
  const auth = await requireOperatorAuth(req);
  if (!auth.ok) return auth.response;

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

    // Handle direct position market close (try Railway supervisor first so in-memory manager/SL/TP stay synced)
    if (action === 'CLOSE_POSITION') {
      const targetSymbol = symbol?.trim();
      if (!targetSymbol) {
        return NextResponse.json({ ok: false, exchange, error: 'رمز العقد مطلوب لإغلاق الصفقة.' }, { status: 400 });
      }

      const engineRes = await notifyRailwayControl(
        { exchange, action: 'CLOSE_POSITION', symbol: targetSymbol },
        8000
      );
      if (engineRes.forwarded) {
        return NextResponse.json({
          ok: true,
          exchange,
          exchangeId: exchange,
          action,
          symbol: targetSymbol,
          engineForwarded: true,
          ...engineRes.body,
        });
      }

      if (!client.hasCredentials()) {
        return NextResponse.json({ ok: false, exchange, error: `مفاتيح ${exchangeLabel} غير مهيأة.` }, { status: 400 });
      }
      const [positions, specs] = await Promise.all([
        client.getPositionRisk(targetSymbol),
        client.getExchangeInfo().catch(() => new Map()),
      ]);
      const target = positions.find((p) => p.symbol === targetSymbol && p.quantity > 0);
      if (!target) {
        return NextResponse.json({ ok: false, exchange, error: `لا يوجد مركز مفتوح على ${targetSymbol}.` }, { status: 404 });
      }
      const spec = specs.get(targetSymbol);
      const stepStr = spec?.marketStepSize ? String(spec.marketStepSize) : spec?.stepSizeStr ?? '0.001';
      const roundedQty = floorToStep(target.quantity, stepStr);
      const qtyToClose = roundedQty > 0 ? roundedQty : target.quantity;
      const qtyStr = spec ? formatByStep(qtyToClose, stepStr) : String(qtyToClose);
      const capabilities = client.getCapabilities?.();
      const positionSide =
        capabilities?.positionMode === 'HEDGE' ? target.direction : undefined;

      await client.cancelAllOpenOrders(targetSymbol).catch(() => undefined);
      const closeSide = target.direction === 'LONG' ? 'SELL' : 'BUY';
      const clientOrderId = `NQS_${crypto.randomBytes(6).toString('hex')}_UCLS`;
      const resp = await client.placeOrder({
        symbol: targetSymbol,
        side: closeSide,
        type: 'MARKET',
        quantity: qtyStr,
        reduceOnly: positionSide ? undefined : true,
        positionSide,
        direction: target.direction,
        leverage: target.leverage,
        marginType: target.marginType === 'CROSSED' ? 'CROSSED' : 'ISOLATED',
        contractSize: target.contractSize ?? spec?.contractSize ?? 1,
        newClientOrderId: clientOrderId,
      });

      if (supabase) {
        const nowIso = new Date().toISOString();
        await Promise.all([
          supabase
            .from('positions')
            .update({
              status: 'CLOSED',
              remaining_quantity: 0,
              closed_at: nowIso,
            })
            .eq('exchange_id', exchange)
            .eq('symbol', targetSymbol)
            .eq('status', 'OPEN'),
          supabase.from('orders').insert({
            exchange_id: exchange,
            symbol: targetSymbol,
            binance_order_id: resp.orderId,
            exchange_order_id: String(resp.orderId),
            client_order_id: resp.clientOrderId || clientOrderId,
            purpose: 'EMERGENCY_CLOSE',
            side: closeSide,
            order_type: 'MARKET',
            quantity: qtyToClose,
            executed_qty: resp.executedQty,
            avg_price: resp.avgPrice,
            reduce_only: true,
            status: resp.status,
          }),
        ]);
      }

      await dispatchNotification({
        exchangeId: exchange,
        eventType: 'TRADE_EXIT',
        severity: 'INFO',
        title: `[${exchangeLabel}] إغلاق يدوي لصفقة ${targetSymbol}`,
        body: `تم إرسال أمر الإغلاق الفوري (${resp.status}).`,
      });
      return NextResponse.json({
        ok: true,
        exchange,
        exchangeId: exchange,
        engineForwarded: false,
        order: resp,
      });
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
      const [openPos, specs] = await Promise.all([
        client.getPositionRisk(),
        client.getExchangeInfo().catch(() => new Map()),
      ]);
      const capabilities = client.getCapabilities?.();
      for (const pos of openPos) {
        if (pos.quantity <= 0) continue;
        const spec = specs.get(pos.symbol);
        const stepStr = spec?.marketStepSize ? String(spec.marketStepSize) : spec?.stepSizeStr ?? '0.001';
        const roundedQty = floorToStep(pos.quantity, stepStr);
        const qtyToClose = roundedQty > 0 ? roundedQty : pos.quantity;
        const qtyStr = spec ? formatByStep(qtyToClose, stepStr) : String(qtyToClose);
        const positionSide = capabilities?.positionMode === 'HEDGE' ? pos.direction : undefined;
        const closeSide = pos.direction === 'LONG' ? 'SELL' : 'BUY';
        const clientOrderId = `NQS_${crypto.randomBytes(6).toString('hex')}_EMRG`;

        await client.cancelAllOpenOrders(pos.symbol).catch(() => undefined);
        const resp = await client.placeOrder({
          symbol: pos.symbol,
          side: closeSide,
          type: 'MARKET',
          quantity: qtyStr,
          reduceOnly: positionSide ? undefined : true,
          positionSide,
          direction: pos.direction,
          leverage: pos.leverage,
          marginType: pos.marginType === 'CROSSED' ? 'CROSSED' : 'ISOLATED',
          contractSize: pos.contractSize ?? spec?.contractSize ?? 1,
          newClientOrderId: clientOrderId,
        });
        if (supabase) {
          await Promise.all([
            supabase
              .from('positions')
              .update({
                status: 'CLOSED',
                remaining_quantity: 0,
                closed_at: new Date().toISOString(),
              })
              .eq('exchange_id', exchange)
              .eq('symbol', pos.symbol)
              .eq('status', 'OPEN'),
            supabase.from('orders').insert({
              exchange_id: exchange,
              symbol: pos.symbol,
              binance_order_id: resp.orderId,
              exchange_order_id: String(resp.orderId),
              client_order_id: resp.clientOrderId || clientOrderId,
              purpose: 'EMERGENCY_CLOSE',
              side: closeSide,
              order_type: 'MARKET',
              quantity: qtyToClose,
              executed_qty: resp.executedQty,
              avg_price: resp.avgPrice,
              reduce_only: true,
              status: resp.status,
            }),
          ]);
        }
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
          exchangeId: exchange,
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
