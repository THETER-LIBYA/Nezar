import { NextResponse } from 'next/server';
import { isEncryptionConfigured } from '@/lib/crypto/secrets';
import { isSupabaseServerConfigured } from '@/lib/supabase/server';
import { resolveServerBinanceClient } from '@/lib/server/binance-resolver';
import { normalizeEngineSecret, normalizeEngineUrl } from '@/lib/server/engine-auth';

export const dynamic = 'force-dynamic';

export async function GET() {
  const engineUrl = normalizeEngineUrl(process.env.ENGINE_URL);
  const engineApiKeyConfigured = Boolean(normalizeEngineSecret(process.env.ENGINE_API_KEY));
  let engineHealthy = false;
  let engineState: string | null = null;

  if (engineUrl) {
    try {
      const resp = await fetch(`${engineUrl}/health`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(3000),
      });
      if (resp.ok) {
        const data = (await resp.json()) as { ok?: boolean; state?: string };
        engineHealthy = Boolean(data.ok);
        engineState = data.state ?? null;
      }
    } catch {
      engineHealthy = false;
    }
  }

  const resolved = await resolveServerBinanceClient();
  let binancePublicReachable = false;
  try {
    await resolved.client.syncServerTime();
    binancePublicReachable = true;
  } catch {
    binancePublicReachable = false;
  }

  return NextResponse.json({
    ok: true,
    timestamp: new Date().toISOString(),
    config: {
      supabaseConfigured: isSupabaseServerConfigured(),
      encryptionConfigured: isEncryptionConfigured(),
      binanceCredentialsSource: resolved.source,
      binanceCredentialsConfigured: resolved.client.hasCredentials(),
      engineUrlConfigured: Boolean(engineUrl),
      engineApiKeyConfigured,
      vapidConfigured: Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY),
    },
    connectivity: {
      binancePublicReachable,
      engineHealthy,
      engineState,
    },
  });
}
