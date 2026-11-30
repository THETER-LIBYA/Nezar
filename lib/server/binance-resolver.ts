import { decryptSecret, isEncryptionConfigured } from '@/lib/crypto/secrets';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { BinanceFuturesRestClient } from '@/engine/binance/rest-client';

export async function resolveServerBinanceClient(): Promise<{
  client: BinanceFuturesRestClient;
  source: 'env' | 'supabase_encrypted' | 'public_only';
  maskedKey?: string;
}> {
  const envKey = process.env.BINANCE_API_KEY?.trim();
  const envSecret = process.env.BINANCE_API_SECRET?.trim();

  if (envKey && envSecret) {
    return {
      client: new BinanceFuturesRestClient({ apiKey: envKey, apiSecret: envSecret }),
      source: 'env',
      maskedKey: `${envKey.slice(0, 4)}****${envKey.slice(-4)}`,
    };
  }

  const supabase = getSupabaseServiceClient();
  if (supabase && isEncryptionConfigured()) {
    const { data: conn } = await supabase
      .from('exchange_connections')
      .select('api_key_masked, api_key_encrypted, api_secret_encrypted')
      .eq('is_active', true)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (conn?.api_key_encrypted && conn?.api_secret_encrypted) {
      try {
        const key = decryptSecret(conn.api_key_encrypted);
        const secret = decryptSecret(conn.api_secret_encrypted);
        return {
          client: new BinanceFuturesRestClient({ apiKey: key, apiSecret: secret }),
          source: 'supabase_encrypted',
          maskedKey: conn.api_key_masked,
        };
      } catch {
        // Fall through to public-only if decryption fails
      }
    }
  }

  return {
    client: new BinanceFuturesRestClient(),
    source: 'public_only',
  };
}
