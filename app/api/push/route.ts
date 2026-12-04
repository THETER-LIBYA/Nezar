import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { dispatchNotification } from '@/engine/notifications/push-service';
import { requireOperatorAuth } from '@/lib/server/operator-auth';

const SubscribeSchema = z.object({
  action: z.enum(['SUBSCRIBE', 'UNSUBSCRIBE', 'TEST']),
  subscription: z
    .object({
      endpoint: z.string().url(),
      keys: z.object({
        p256dh: z.string().min(10),
        auth: z.string().min(6),
      }),
    })
    .optional(),
});

export async function POST(req: NextRequest) {
  const auth = await requireOperatorAuth(req);
  if (!auth.ok) return auth.response;

  try {
    const body = await req.json();
    const parsed = SubscribeSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: 'بيانات الاشتراك غير صالحة.' }, { status: 400 });
    }

    const supabase = getSupabaseServiceClient();
    if (!supabase) {
      return NextResponse.json(
        { ok: false, error: 'Supabase غير مهيأ لحفظ اشتراكات الإشعارات.' },
        { status: 503 }
      );
    }

    if (parsed.data.action === 'SUBSCRIBE' && parsed.data.subscription) {
      const { endpoint, keys } = parsed.data.subscription;
      const { error } = await supabase.from('push_subscriptions').upsert(
        {
          endpoint,
          p256dh: keys.p256dh,
          auth: keys.auth,
          user_agent: req.headers.get('user-agent') ?? null,
          is_active: true,
        },
        { onConflict: 'endpoint' }
      );
      if (error) {
        return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
      }
      return NextResponse.json({ ok: true });
    }

    if (parsed.data.action === 'UNSUBSCRIBE' && parsed.data.subscription) {
      await supabase
        .from('push_subscriptions')
        .update({ is_active: false })
        .eq('endpoint', parsed.data.subscription.endpoint);
      return NextResponse.json({ ok: true });
    }

    if (parsed.data.action === 'TEST') {
      if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) {
        return NextResponse.json(
          { ok: false, error: 'مفاتيح VAPID غير مهيأة على الخادم.' },
          { status: 400 }
        );
      }
      const res = await dispatchNotification({
        eventType: 'TRADE_ENTRY',
        severity: 'INFO',
        title: 'NIZAR QUANT SCALPER',
        body: 'اختبار إشعارات Web Push الحقيقية يعمل بنجاح.',
        dedupeKey: `test-${Date.now()}`,
      });
      return NextResponse.json({ ok: true, ...res });
    }

    return NextResponse.json({ ok: false, error: 'إجراء ناقص.' }, { status: 400 });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : 'خطأ في نظام الإشعارات' },
      { status: 500 }
    );
  }
}
