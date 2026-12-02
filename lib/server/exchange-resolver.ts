import { decryptSecret, isEncryptionConfigured } from '@/lib/crypto/secrets';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { resolveServerBinanceClient } from './binance-resolver';
import { MexcFuturesRestClient } from '@/engine/mexc/rest-client';
import type { ExchangeRestClient } from '@/engine/exchange/types';
import type { ExchangeId } from '@/engine/types';

export function parseExchangeId(raw?: string | null): ExchangeId {
  return raw === 'mexc' ? 'mexc' : 'binance';
}

export async function resolveServerExchangeClient(exchangeId: ExchangeId): Promise<{
  exchangeId: ExchangeId;
  client: ExchangeRestClient;
  source: 'env' | 'supabase_encrypted' | 'public_only';
  maskedKey?: string;
}> {
  if (exchangeId === 'binance') {
    const res = await resolveServerBinanceClient();
    return {
      exchangeId: 'binance',
      client: res.client as unknown as ExchangeRestClient,
      source: res.source,
      maskedKey: res.maskedKey,
    };
  }

  const envKey = process.env.MEXC_API_KEY?.trim();
  const envSecret = process.env.MEXC_API_SECRET?.trim();
  if (envKey && envSecret) {
    return {
      exchangeId: 'mexc',
      client: new MexcFuturesRestClient({ apiKey: envKey, apiSecret: envSecret }) as unknown as ExchangeRestClient,
      source: 'env',
      maskedKey: `${envKey.slice(0, 4)}****${envKey.slice(-4)}`,
    };
  }

  const supabase = getSupabaseServiceClient();
  if (supabase && isEncryptionConfigured()) {
    const { data: conn, error } = await supabase
      .from('exchange_connections')
      .select('api_key_masked, api_key_encrypted, api_secret_encrypted')
      .eq('exchange_id', 'mexc')
      .eq('is_active', true)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!error && conn?.api_key_encrypted && conn?.api_secret_encrypted) {
      try {
        const key = decryptSecret(conn.api_key_encrypted);
        const secret = decryptSecret(conn.api_secret_encrypted);
        return {
          exchangeId: 'mexc',
          client: new MexcFuturesRestClient({ apiKey: key, apiSecret: secret }) as unknown as ExchangeRestClient,
          source: 'supabase_encrypted',
          maskedKey: conn.api_key_masked,
        };
      } catch {
        // Fall through to public-only if decryption fails
      }
    }
  }

  return {
    exchangeId: 'mexc',
    client: new MexcFuturesRestClient() as unknown as ExchangeRestClient,
    source: 'public_only',
  };
}
