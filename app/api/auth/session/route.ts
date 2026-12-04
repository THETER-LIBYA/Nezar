import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import {
  buildSessionCookieConfig,
  claimInitialOperatorPasscode,
  createOperatorSessionToken,
  isOperatorAuthEnforced,
  OPERATOR_SESSION_COOKIE,
  requireOperatorAuth,
  requiresOperatorSetup,
  verifyOperatorPasscode,
} from '@/lib/server/operator-auth';

const SessionActionSchema = z.object({
  action: z.enum(['LOGIN', 'CLAIM']).optional().default('LOGIN'),
  passcode: z.string().min(1).max(160),
});

export async function GET(req: NextRequest) {
  const authEnforced = isOperatorAuthEnforced();
  const setupNeeded = await requiresOperatorSetup();

  if (!authEnforced) {
    return NextResponse.json({
      ok: true,
      authenticated: true,
      authEnforced: false,
      requiresSetup: false,
    });
  }

  const auth = await requireOperatorAuth(req);
  return NextResponse.json({
    ok: true,
    authenticated: auth.ok,
    authEnforced: true,
    requiresSetup: setupNeeded,
  });
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const parsed = SessionActionSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: 'يرجى إدخال رمز دخول صالح.' }, { status: 400 });
    }

    const { action, passcode } = parsed.data;
    const setupNeeded = await requiresOperatorSetup();

    if (action === 'CLAIM' || setupNeeded) {
      const claimRes = await claimInitialOperatorPasscode(passcode);
      if (!claimRes.ok) {
        return NextResponse.json({ ok: false, error: claimRes.error }, { status: 400 });
      }
    } else {
      const valid = await verifyOperatorPasscode(passcode);
      if (!valid) {
        return NextResponse.json(
          { ok: false, authRequired: true, error: 'رمز المشغل غير صحيح.' },
          { status: 401 }
        );
      }
    }

    const sessionToken = createOperatorSessionToken();
    const resp = NextResponse.json({
      ok: true,
      authenticated: true,
      authEnforced: isOperatorAuthEnforced(),
      requiresSetup: false,
      sessionToken,
    });

    const cookieCfg = buildSessionCookieConfig(req);
    resp.cookies.set(cookieCfg.name, sessionToken, {
      httpOnly: cookieCfg.httpOnly,
      path: cookieCfg.path,
      maxAge: cookieCfg.maxAge,
      secure: cookieCfg.secure,
      sameSite: cookieCfg.sameSite,
    });
    return resp;
  } catch {
    return NextResponse.json({ ok: false, error: 'فشل إنشاء جلسة المشغل.' }, { status: 400 });
  }
}

export async function DELETE(req: NextRequest) {
  const cookieCfg = buildSessionCookieConfig(req);
  const resp = NextResponse.json({ ok: true, authenticated: false });
  resp.cookies.set(OPERATOR_SESSION_COOKIE, '', {
    httpOnly: cookieCfg.httpOnly,
    path: cookieCfg.path,
    maxAge: 0,
    secure: cookieCfg.secure,
    sameSite: cookieCfg.sameSite,
  });
  return resp;
}
