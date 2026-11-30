import { redactSecrets } from '@/lib/crypto/secrets';
import { getSupabaseServiceClient } from '@/lib/supabase/server';

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'FATAL';

interface LogEntry {
  level: LogLevel;
  component: string;
  message: string;
  context?: Record<string, unknown>;
}

const LOG_BUFFER: LogEntry[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;

async function flushLogsToSupabase(): Promise<void> {
  flushTimer = null;
  if (LOG_BUFFER.length === 0) return;

  const client = getSupabaseServiceClient();
  if (!client) {
    LOG_BUFFER.length = 0;
    return;
  }

  const batch = LOG_BUFFER.splice(0, 50);
  try {
    await client.from('system_logs').insert(
      batch.map((item) => ({
        level: item.level,
        component: item.component,
        message: item.message,
        context: item.context ?? {},
      }))
    );
  } catch {
    // Do not recurse into logger on DB logging error
  }
}

export function logEvent(
  level: LogLevel,
  component: string,
  message: string,
  context?: Record<string, unknown>
): void {
  const safeContext = context
    ? (redactSecrets(context) as Record<string, unknown>)
    : undefined;

  const payload = {
    ts: new Date().toISOString(),
    level,
    component,
    message: String(redactSecrets(message)),
    ...(safeContext ? { context: safeContext } : {}),
  };

  if (level === 'ERROR' || level === 'FATAL') {
    console.error(JSON.stringify(payload));
  } else if (level === 'WARN') {
    console.warn(JSON.stringify(payload));
  } else {
    console.log(JSON.stringify(payload));
  }

  if (level !== 'DEBUG') {
    LOG_BUFFER.push({ level, component, message: payload.message, context: safeContext });
    if (LOG_BUFFER.length >= 25) {
      void flushLogsToSupabase();
    } else if (!flushTimer) {
      flushTimer = setTimeout(() => {
        void flushLogsToSupabase();
      }, 3000);
    }
  }
}

export async function flushLogsNow(): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  await flushLogsToSupabase();
}
