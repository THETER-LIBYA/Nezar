import * as webpush from 'web-push';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import type { ExchangeId } from '../types';
import { logEvent } from '../utils/logger';

export type PushSeverity = 'INFO' | 'SUCCESS' | 'WARNING' | 'ERROR';

export interface NotificationPayload {
  exchangeId?: ExchangeId;
  eventType:
    | 'TRADE_ENTRY'
    | 'TRADE_EXIT'
    | 'TP_HIT'
    | 'SL_HIT'
    | 'BINANCE_ERROR'
    | 'SYNC_ISSUE'
    | 'RISK_LIMIT'
    | 'ENGINE_STOPPED';
  severity: PushSeverity;
  title: string;
  body: string;
  metadata?: Record<string, unknown>;
  dedupeKey?: string;
}

const recentNotifications = new Map<string, number>();

function pruneRecentNotifications(now: number): void {
  if (recentNotifications.size <= 100) return;
  for (const [k, ts] of recentNotifications.entries()) {
    if (now - ts >= 60_000) {
      recentNotifications.delete(k);
    }
  }
}

function configureVapid(): boolean {
  const pub = process.env.VAPID_PUBLIC_KEY?.trim();
  const priv = process.env.VAPID_PRIVATE_KEY?.trim();
  const subject = process.env.VAPID_SUBJECT?.trim() || 'mailto:admin@nizarquant.local';
  if (!pub || !priv) return false;
  webpush.setVapidDetails(subject, pub, priv);
  return true;
}

export async function dispatchNotification(payload: NotificationPayload): Promise<{
  stored: boolean;
  pushSentCount: number;
}> {
  const exchangeId: ExchangeId =
    payload.exchangeId ??
    (payload.metadata?.exchangeId === 'mexc'
      ? 'mexc'
      : 'binance');
  const dedupeKey = payload.dedupeKey ?? `${exchangeId}:${payload.eventType}:${payload.title}`;
  const now = Date.now();
  pruneRecentNotifications(now);
  const prevAt = recentNotifications.get(dedupeKey);
  if (prevAt && now - prevAt < 30_000) {
    return { stored: false, pushSentCount: 0 };
  }
  recentNotifications.set(dedupeKey, now);

  const supabase = getSupabaseServiceClient();
  let stored = false;
  let pushSentCount = 0;

  const vapidReady = configureVapid();

  if (supabase) {
    if (vapidReady) {
      const { data: subs } = await supabase
        .from('push_subscriptions')
        .select('id, endpoint, p256dh, auth')
        .eq('is_active', true);

      if (subs && subs.length > 0) {
        const pushMessage = JSON.stringify({
          title: payload.title,
          body: payload.body,
          tag: dedupeKey,
          data: {
            exchangeId,
            eventType: payload.eventType,
            severity: payload.severity,
            ...(payload.metadata ?? {}),
          },
        });

        await Promise.all(
          subs.map(async (sub) => {
            try {
              await webpush.sendNotification(
                {
                  endpoint: sub.endpoint,
                  keys: { p256dh: sub.p256dh, auth: sub.auth },
                },
                pushMessage
              );
              pushSentCount++;
            } catch (err) {
              const statusCode = (err as { statusCode?: number }).statusCode;
              if (statusCode === 404 || statusCode === 410) {
                await supabase
                  .from('push_subscriptions')
                  .update({ is_active: false })
                  .eq('id', sub.id);
              } else {
                logEvent('WARN', 'push_service', 'Web Push delivery failed', {
                  statusCode,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            }
          })
        );
      }
    }

    const row = {
      exchange_id: exchangeId,
      event_type: payload.eventType,
      severity: payload.severity,
      title: payload.title,
      body: payload.body,
      metadata: payload.metadata ?? {},
      delivered_push: pushSentCount > 0,
    };
    const { error } = await supabase.from('notifications').insert(row);
    if (error && exchangeId === 'binance') {
      const { error: legacyErr } = await supabase.from('notifications').insert({
        event_type: payload.eventType,
        severity: payload.severity,
        title: payload.title,
        body: payload.body,
        metadata: payload.metadata ?? {},
        delivered_push: pushSentCount > 0,
      });
      stored = !legacyErr;
    } else {
      stored = !error;
    }
  }

  return { stored, pushSentCount };
}
