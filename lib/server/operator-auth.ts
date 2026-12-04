import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { normalizeEngineSecret } from './engine-auth';

export const OPERATOR_SESSION_COOKIE = 'nqs_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const EPHEMERAL_FALLBACK_KEY = crypto.randomBytes(32).toString('hex');

interface ClaimedAdminHash {
  salt: string;
  hash: string;
}

let cachedClaimedAdmin: ClaimedAdminHash | null = null;

function getSessionSigningSecret(): string {
  const dashKey = normalizeEngineSecret(process.env.DASHBOARD_ACCESS_KEY);
  const encKey = process.env.ENCRYPTION_KEY?.trim() || '';
  const engineKey = normalizeEngineSecret(process.env.ENGINE_API_KEY);
  return dashKey || encKey || engineKey || EPHEMERAL_FALLBACK_KEY;
}

export function getEnvOperatorPasscode(): string {
  const dashKey = normalizeEngineSecret(process.env.DASHBOARD_ACCESS_KEY);
  if (dashKey) return dashKey;
  if (process.env.NODE_ENV === 'production' && !process.env.VITEST) {
    return normalizeEngineSecret(process.env.ENGINE_API_KEY);
  }
  return '';
}

export function isOperatorAuthEnforced(): boolean {
  return (
    Boolean(normalizeEngineSecret(process.env.DASHBOARD_ACCESS_KEY)) ||
    (process.env.NODE_ENV === 'production' && !process.env.VITEST)
  );
}

async function loadClaimedAdminHash(): Promise<ClaimedAdminHash | null> {
  if (cachedClaimedAdmin) return cachedClaimedAdmin;
  const supabase = getSupabaseServiceClient();
  if (!supabase) return null;
  try {
    const { data } = await supabase
      .from('system_logs')
      .select('details')
      .eq('component', 'operator_auth')
      .eq('event_type', 'ADMIN_CLAIM')
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();
    const details = data?.details as { salt?: unknown; hash?: unknown } | undefined;
    if (typeof details?.salt === 'string' && typeof details?.hash === 'string') {
      cachedClaimedAdmin = { salt: details.salt, hash: details.hash };
      return cachedClaimedAdmin;
    }
  } catch {
    // Non-fatal if system_logs unavailable
  }
  return null;
}

export async function requiresOperatorSetup(): Promise<boolean> {
  if (!isOperatorAuthEnforced()) return false;
  if (getEnvOperatorPasscode()) return false;
  const claimed = await loadClaimedAdminHash();
  return !claimed;
}

export async function claimInitialOperatorPasscode(
  passcode: string
): Promise<{ ok: boolean; error?: string }> {
  if (getEnvOperatorPasscode()) {
    return { ok: false, error: 'تم ضبط رمز الدخول عبر إعدادات الخادم بالفعل.' };
  }
  const trimmed = passcode.trim();
  if (trimmed.length < 8 || trimmed.length > 128) {
    return { ok: false, error: 'يجب أن يتكون رمز المشغل من 8 أحرف على الأقل.' };
  }
  const existing = await loadClaimedAdminHash();
  if (existing) {
    return { ok: false, error: 'تم تعيين رمز المشغل مسبقاً. استخدم تسجيل الدخول.' };
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(trimmed, salt, 32).toString('hex');
  const record = { salt, hash };

  const supabase = getSupabaseServiceClient();
  if (supabase) {
    const { error } = await supabase.from('system_logs').insert({
      exchange_id: 'binance',
      level: 'INFO',
      component: 'operator_auth',
      event_type: 'ADMIN_CLAIM',
      message: 'Initial operator passcode claimed',
      details: record,
    });
    if (error) {
      return { ok: false, error: 'تعذر حفظ رمز المشغل الأولي.' };
    }
  }

  cachedClaimedAdmin = record;
  return { ok: true };
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  const aBuf = Buffer.from(aHex, 'hex');
  const bBuf = Buffer.from(bHex, 'hex');
  if (aBuf.length === 0 || aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

export async function verifyOperatorPasscode(candidate: string): Promise<boolean> {
  const trimmed = candidate.trim();
  if (!trimmed) return false;

  const envPass = getEnvOperatorPasscode();
  if (envPass) {
    const candidateDigest = crypto.createHash('sha256').update(trimmed).digest();
    const expectedDigest = crypto.createHash('sha256').update(envPass).digest();
    return crypto.timingSafeEqual(candidateDigest, expectedDigest);
  }

  const claimed = await loadClaimedAdminHash();
  if (!claimed) return false;
  const candidateHash = crypto.scryptSync(trimmed, claimed.salt, 32).toString('hex');
  return timingSafeHexEqual(candidateHash, claimed.hash);
}

export function createOperatorSessionToken(): string {
  const payload = {
    sub: 'operator',
    iat: Date.now(),
    exp: Date.now() + SESSION_TTL_MS,
    nonce: crypto.randomBytes(12).toString('hex'),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigB64 = crypto
    .createHmac('sha256', getSessionSigningSecret())
    .update(payloadB64)
    .digest('base64url');
  return `${payloadB64}.${sigB64}`;
}

export function verifyOperatorSessionToken(token: string | undefined | null): boolean {
  if (!token || typeof token !== 'string') return false;
  const parts = token.trim().split('.');
  if (parts.length !== 2) return false;
  const [payloadB64, providedSig] = parts;
  if (!payloadB64 || !providedSig) return false;

  const expectedSig = crypto
    .createHmac('sha256', getSessionSigningSecret())
    .update(payloadB64)
    .digest('base64url');

  const aBuf = Buffer.from(providedSig, 'utf8');
  const bBuf = Buffer.from(expectedSig, 'utf8');
  if (aBuf.length !== bBuf.length || !crypto.timingSafeEqual(aBuf, bBuf)) {
    return false;
  }

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
      sub?: string;
      exp?: number;
    };
    return parsed.sub === 'operator' && typeof parsed.exp === 'number' && parsed.exp > Date.now();
  } catch {
    return false;
  }
}

export function verifyCsrfRequest(req: NextRequest): boolean {
  const xrw = req.headers.get('x-requested-with')?.toLowerCase();
  const origin = req.headers.get('origin');
  const referer = req.headers.get('referer');
  const targetHost =
    req.headers.get('x-forwarded-host')?.split(',')[0]?.trim().toLowerCase() ??
    req.headers.get('host')?.toLowerCase() ??
    req.nextUrl?.host?.toLowerCase() ??
    '';

  if (origin) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      if (targetHost && originHost !== targetHost) return false;
      return true;
    } catch {
      return false;
    }
  }

  if (referer) {
    try {
      const refHost = new URL(referer).host.toLowerCase();
      if (targetHost && refHost !== targetHost) return false;
      return true;
    } catch {
      return false;
    }
  }

  return xrw === 'xmlhttprequest';
}

export function buildSessionCookieConfig(req: NextRequest) {
  const forwardedProto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
  const isSecure =
    req.nextUrl?.protocol === 'https:' ||
    forwardedProto === 'https' ||
    process.env.NODE_ENV === 'production';

  return {
    name: OPERATOR_SESSION_COOKIE,
    httpOnly: true,
    path: '/',
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
    secure: isSecure,
    sameSite: (isSecure ? 'none' : 'lax') as 'none' | 'lax',
  };
}

export type OperatorAuthResult =
  | { ok: true; method: 'bypass_dev' | 'bearer_session' | 'bearer_passcode' | 'cookie' }
  | { ok: false; response: NextResponse };

export async function requireOperatorAuth(req: NextRequest): Promise<OperatorAuthResult> {
  if (!isOperatorAuthEnforced()) {
    return { ok: true, method: 'bypass_dev' };
  }

  const authHeader = req.headers.get('authorization');
  if (authHeader) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match) {
      const token = match[1].trim();
      if (verifyOperatorSessionToken(token)) {
        return { ok: true, method: 'bearer_session' };
      }
      if (await verifyOperatorPasscode(token)) {
        return { ok: true, method: 'bearer_passcode' };
      }
    }
    const setupNeeded = await requiresOperatorSetup();
    return {
      ok: false,
      response: NextResponse.json(
        {
          ok: false,
          authRequired: true,
          requiresSetup: setupNeeded,
          error: 'رمز الجلسة غير صالح أو منتهي الصلاحية.',
        },
        { status: 401 }
      ),
    };
  }

  const cookieToken = req.cookies.get(OPERATOR_SESSION_COOKIE)?.value;
  if (verifyOperatorSessionToken(cookieToken)) {
    const method = req.method.toUpperCase();
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && !verifyCsrfRequest(req)) {
      return {
        ok: false,
        response: NextResponse.json(
          { ok: false, error: 'تم رفض الطلب أمنياً: فشل التحقق من مصدر الطلب (CSRF).' },
          { status: 403 }
        ),
      };
    }
    return { ok: true, method: 'cookie' };
  }

  const setupNeeded = await requiresOperatorSetup();
  return {
    ok: false,
    response: NextResponse.json(
      {
        ok: false,
        authRequired: true,
        requiresSetup: setupNeeded,
        error: setupNeeded
          ? 'يرجى تعيين رمز المشغل لأول مرة لحماية النظام.'
          : 'يرجى إدخال رمز المشغل للوصول إلى لوحة التحكم.',
      },
      { status: 401 }
    ),
  };
}

export function _resetClaimedAdminForTests(): void {
  cachedClaimedAdmin = null;
}
