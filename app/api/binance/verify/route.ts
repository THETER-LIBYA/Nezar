import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { encryptSecret, isEncryptionConfigured, maskApiKey } from '@/lib/crypto/secrets';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { BinanceFuturesRestClient } from '@/engine/binance/rest-client';
import { normalizeEngineSecret, normalizeEngineUrl } from '@/lib/server/engine-auth';
import { requireOperatorAuth } from '@/lib/server/operator-auth';

const VerifySchema = z.object({
  apiKey: z.string().min(10).max(128),
  apiSecret: z.string().min(10).max(128),
  saveEncrypted: z.boolean().optional().default(true),
});

export async function POST(req: NextRequest) {
  const auth = await requireOperatorAuth(req);
  if (!auth.ok) return auth.response;

  try {
    const body = await req.json();
    const parsed = VerifySchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { ok: false, error: 'صيغة مفاتيح API غير صالحة.' },
        { status: 400 }
      );
    }

    const { apiKey, apiSecret, saveEncrypted } = parsed.data;
    const client = new BinanceFuturesRestClient({ apiKey, apiSecret });
    const verification = await client.verifyCredentialsAndPermissions();

    if (!verification.valid) {
      return NextResponse.json(
        {
          ok: false,
          error: verification.error ?? 'فشل التحقق من مفاتيح Binance.',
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
          error:
            verification.error ??
            'تم رفض المفتاح أمنياً: صلاحية السحب (enableWithdrawals) مفعّلة على مفتاح API! يرجى تعطيل صلاحية السحب وإبقاء القراءة وFutures فقط.',
          failedPermission: verification.failedPermission ?? 'enableWithdrawals',
          verification,
        },
        { status: 403 }
      );
    }

    if (!verification.canTrade) {
      return NextResponse.json(
        {
          ok: false,
          error:
            verification.error ??
            'فشل التحقق من الصلاحيات: صلاحية التداول على العقود الآجلة (enableFutures / account.canTrade) غير مفعّلة.',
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

        const accountPayload = {
          exchange_id: 'binance',
          account_label: 'primary',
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
          const legacyPayload = {
            account_label: 'primary',
            can_trade: verification.canTrade,
            can_withdraw: verification.canWithdraw,
            fee_tier: verification.feeTier,
            total_wallet_balance: verification.totalWalletBalance,
            available_balance: verification.availableBalance,
            last_synced_at: new Date().toISOString(),
          };
          const fallback = await supabase
            .from('accounts')
            .upsert(legacyPayload, { onConflict: 'account_label' })
            .select('id')
            .single();
          accountRow = fallback.data;
        }

        const deact = await supabase
          .from('exchange_connections')
          .update({ is_active: false })
          .eq('exchange_id', 'binance');
        if (deact.error) {
          await supabase.from('exchange_connections').update({ is_active: false }).eq('is_active', true);
        }

        const { error: insertErr } = await supabase.from('exchange_connections').insert({
          exchange_id: 'binance',
          account_id: accountRow?.id ?? null,
          api_key_masked: masked,
          api_key_encrypted: encKey,
          api_secret_encrypted: encSecret,
          ip_restricted: Boolean(verification.ipRestricted),
          server_egress_ip: verification.serverEgressIp ?? null,
          permissions_verified: true,
          futures_enabled: verification.canTrade,
          withdraw_disabled: !verification.canWithdraw,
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
          body: JSON.stringify({ action: 'RELOAD_CREDENTIALS' }),
          signal: AbortSignal.timeout(5000),
        });
        engineReloaded = reloadResp.ok;
      } catch {
        engineReloaded = false;
      }
    }

    return NextResponse.json({
      ok: true,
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
