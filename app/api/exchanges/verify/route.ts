import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { encryptSecret, isEncryptionConfigured, maskApiKey } from '@/lib/crypto/secrets';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { BinanceFuturesRestClient } from '@/engine/binance/rest-client';
import { MexcFuturesRestClient } from '@/engine/mexc/rest-client';
import { normalizeEngineSecret, normalizeEngineUrl } from '@/lib/server/engine-auth';
import { requireOperatorAuth } from '@/lib/server/operator-auth';
import type { ExchangeRestClient } from '@/engine/exchange/types';

const VerifyExchangeSchema = z.object({
  exchange: z.enum(['binance', 'mexc']).default('binance'),
  apiKey: z.string().min(8).max(160),
  apiSecret: z.string().min(8).max(160),
  saveEncrypted: z.boolean().optional().default(true),
});

export async function POST(req: NextRequest) {
  const auth = await requireOperatorAuth(req);
  if (!auth.ok) return auth.response;

  try {
    const body = await req.json();
    const parsed = VerifyExchangeSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { ok: false, error: 'صيغة مفاتيح API أو اسم المنصة غير صالح.' },
        { status: 400 }
      );
    }

    const { exchange, apiKey, apiSecret, saveEncrypted } = parsed.data;
    const exchangeLabel = exchange === 'mexc' ? 'MEXC' : 'Binance';
    const client: ExchangeRestClient =
      exchange === 'mexc'
        ? (new MexcFuturesRestClient({ apiKey, apiSecret }) as unknown as ExchangeRestClient)
        : (new BinanceFuturesRestClient({ apiKey, apiSecret }) as unknown as ExchangeRestClient);

    const verification = await client.verifyCredentialsAndPermissions();

    if (!verification.valid) {
      return NextResponse.json(
        {
          ok: false,
          exchange,
          error: verification.error ?? `فشل التحقق من مفاتيح ${exchangeLabel}.`,
          failedPermission: verification.failedPermission ?? null,
          verification,
        },
        { status: 400 }
      );
    }

    if (verification.canWithdraw) {
      return NextResponse.json(
        {
          ok: false,
          exchange,
          error:
            verification.error ??
            `تم رفض المفتاح أمنياً على ${exchangeLabel}: صلاحية السحب مفعّلة! يرجى تعطيل صلاحية السحب وإبقاء القراءة وتداول العقود فقط.`,
          failedPermission: verification.failedPermission ?? 'enableWithdrawals',
          verification,
        },
        { status: 403 }
      );
    }

    // For MEXC, if read credentials are valid and withdrawals disabled, allow saving even if OpenAPI futures execution is in maintenance
    // so Paper Trading, Live Account Balance, and ML run seamlessly, while surfacing executionSupported=false clearly.
    const executionRestrictedOnly =
      exchange === 'mexc' &&
      !verification.canTrade &&
      verification.capabilities &&
      !verification.capabilities.executionSupported;

    if (!verification.canTrade && !executionRestrictedOnly) {
      return NextResponse.json(
        {
          ok: false,
          exchange,
          error:
            verification.error ??
            `فشل التحقق من الصلاحيات على ${exchangeLabel}: صلاحية تداول العقود الآجلة غير مفعّلة.`,
          failedPermission: verification.failedPermission ?? 'enableFutures',
          verification,
        },
        { status: 403 }
      );
    }

    let savedToSupabase = false;
    let saveError: string | undefined;

    if (saveEncrypted) {
      const supabase = getSupabaseServiceClient();
      if (!supabase) {
        saveError = 'Supabase غير مهيأ لحفظ المفاتيح المشفرة.';
      } else if (!isEncryptionConfigured()) {
        saveError = 'متغير ENCRYPTION_KEY غير مهيأ لتشفير المفاتيح.';
      } else {
        const masked = maskApiKey(apiKey);
        const encKey = encryptSecret(apiKey);
        const encSecret = encryptSecret(apiSecret);

        const accountLabel = exchange === 'mexc' ? 'mexc_primary' : 'primary';
        const accountPayload = {
          exchange_id: exchange,
          account_label: accountLabel,
          can_trade: verification.canTrade,
          can_withdraw: verification.canWithdraw,
          fee_tier: verification.feeTier,
          total_wallet_balance: verification.totalWalletBalance,
          available_balance: verification.availableBalance,
          last_synced_at: new Date().toISOString(),
        };

        let { data: accountRow, error: acctErr } = await supabase
          .from('accounts')
          .upsert(accountPayload, { onConflict: 'exchange_id,account_label' })
          .select('id')
          .single();

        if (acctErr) {
          const fallback = await supabase
            .from('accounts')
            .upsert(accountPayload, { onConflict: 'account_label' })
            .select('id')
            .single();
          accountRow = fallback.data;
        }

        await supabase.from('exchange_connections').update({ is_active: false }).eq('exchange_id', exchange);

        const { error: insertErr } = await supabase.from('exchange_connections').insert({
          exchange_id: exchange,
          account_id: accountRow?.id ?? null,
          api_key_masked: masked,
          api_key_encrypted: encKey,
          api_secret_encrypted: encSecret,
          ip_restricted: Boolean(verification.ipRestricted),
          server_egress_ip: verification.serverEgressIp ?? null,
          permissions_verified: true,
          futures_enabled: verification.canTrade,
          withdraw_disabled: !verification.canWithdraw,
          capabilities: verification.capabilities ?? null,
          is_active: true,
          last_verified_at: new Date().toISOString(),
        });

        if (insertErr) {
          saveError = insertErr.message;
        } else {
          savedToSupabase = true;
        }
      }
    }

    let engineReloaded = false;
    const engineUrl = normalizeEngineUrl(process.env.ENGINE_URL);
    const engineApiKey = normalizeEngineSecret(process.env.ENGINE_API_KEY);
    if (savedToSupabase && engineUrl) {
      try {
        const reloadResp = await fetch(`${engineUrl}/control`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(engineApiKey ? { Authorization: `Bearer ${engineApiKey}` } : {}),
          },
          body: JSON.stringify({ exchange, action: 'RELOAD_CREDENTIALS' }),
          signal: AbortSignal.timeout(5000),
        });
        engineReloaded = reloadResp.ok;
      } catch {
        engineReloaded = false;
      }
    }

    return NextResponse.json({
      ok: true,
      exchange,
      maskedKey: maskApiKey(apiKey),
      verification: {
        canTrade: verification.canTrade,
        canWithdraw: verification.canWithdraw,
        ipRestricted: Boolean(verification.ipRestricted),
        serverEgressIp: verification.serverEgressIp ?? null,
        feeTier: verification.feeTier,
        totalWalletBalance: verification.totalWalletBalance,
        availableBalance: verification.availableBalance,
        permissions: verification.permissions,
        capabilities: verification.capabilities ?? null,
        timeOffsetMs: client.getTimeOffsetMs(),
      },
      savedToSupabase,
      engineReloaded,
      saveError,
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : 'خطأ غير متوقع أثناء التحقق' },
      { status: 500 }
    );
  }
}
