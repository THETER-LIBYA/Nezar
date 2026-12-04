export function normalizeEngineSecret(raw: string | undefined): string {
  if (!raw) return '';
  let val = raw.trim();
  if (
    (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
    (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
  ) {
    val = val.slice(1, -1).trim();
  }
  if (/^Bearer\s+/i.test(val)) {
    val = val.replace(/^Bearer\s+/i, '').trim();
  }
  return val;
}

export function normalizeEngineUrl(raw: string | undefined): string {
  if (!raw) return '';
  let val = raw.trim();
  if (
    (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
    (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
  ) {
    val = val.slice(1, -1).trim();
  }
  return val.replace(/\/+$/, '');
}

export function buildEngineAuthDiagnosticMessage(vercelHasKey: boolean): string {
  if (!vercelHasKey) {
    return 'فشل مصادقة محرك Railway (401): متغير ENGINE_API_KEY غير مهيأ على Vercel. أضف نفس قيمة ENGINE_API_KEY في إعدادات Vercel وRailway ثم أعد النشر.';
  }
  return 'فشل مصادقة محرك Railway (401 Unauthorized): قيمة ENGINE_API_KEY في Vercel لا تطابق القيمة المضبوطة في Railway (أو غير مهيأة في Railway). تأكد من تطابق المتغير في المنصتين ثم أعد النشر.';
}

export async function notifyRailwayControl(
  payload: { exchange: 'binance' | 'mexc'; action: string; symbol?: string },
  timeoutMs = 5000
): Promise<{ forwarded: boolean; status: number | null; body: Record<string, unknown> }> {
  const engineUrl = normalizeEngineUrl(process.env.ENGINE_URL);
  if (!engineUrl) {
    return { forwarded: false, status: null, body: {} };
  }
  const engineApiKey = normalizeEngineSecret(process.env.ENGINE_API_KEY);
  try {
    const resp = await fetch(`${engineUrl}/control`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(engineApiKey ? { Authorization: `Bearer ${engineApiKey}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    return { forwarded: resp.ok, status: resp.status, body };
  } catch {
    return { forwarded: false, status: null, body: {} };
  }
}
