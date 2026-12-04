'use client';

import React, { useState } from 'react';
import {
  Bell,
  Download,
  KeyRound,
  OctagonAlert,
  Save,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react';
import { usePWAInstall } from '@/hooks/usePWAInstall';
import type { DashboardData, DashboardSettings, ExchangeId } from './types';

interface SettingsViewProps {
  exchangeId: ExchangeId;
  data: DashboardData;
  sessionToken?: string | null;
  onAuthRequired?: (requiresSetup?: boolean, error?: string) => void;
  onRefresh: () => Promise<void>;
  onEmergencyStop: () => Promise<void>;
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export function SettingsView({
  exchangeId,
  data,
  sessionToken,
  onAuthRequired,
  onRefresh,
  onEmergencyStop,
}: SettingsViewProps) {
  const exchangeLabel = exchangeId === 'mexc' ? 'MEXC' : 'Binance';

  // Binance API form state
  const [binanceKey, setBinanceKey] = useState('');
  const [binanceSecret, setBinanceSecret] = useState('');
  const [verifyingBinance, setVerifyingBinance] = useState(false);
  const [binanceMsg, setBinanceMsg] = useState<{ ok: boolean; text: string } | null>(null);

  // MEXC API form state
  const [mexcKey, setMexcKey] = useState('');
  const [mexcSecret, setMexcSecret] = useState('');
  const [verifyingMexc, setVerifyingMexc] = useState(false);
  const [mexcMsg, setMexcMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const [form, setForm] = useState<DashboardSettings>(data.settings);
  const [isDirty, setIsDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<string | null>(null);

  const [pushStatus, setPushStatus] = useState<string | null>(null);
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showIosHelp, setShowIosHelp] = useState(false);

  const [prevExchange, setPrevExchange] = useState(exchangeId);
  const serializedSettings = JSON.stringify(data.settings);
  const [prevSerializedSettings, setPrevSerializedSettings] = useState(serializedSettings);
  if (prevExchange !== exchangeId) {
    setPrevExchange(exchangeId);
    setPrevSerializedSettings(serializedSettings);
    setForm(data.settings);
    setIsDirty(false);
    setSaveMsg(null);
  } else if (!isDirty && serializedSettings !== prevSerializedSettings) {
    setPrevSerializedSettings(serializedSettings);
    setForm(data.settings);
  }

  const updateForm = (patch: Partial<DashboardSettings>) => {
    setIsDirty(true);
    setForm((prev) => ({ ...prev, ...patch }));
  };

  const buildHeaders = (): Record<string, string> => ({
    'Content-Type': 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
  });

  const handleVerifyExchange = async (targetExchange: ExchangeId, e: React.FormEvent) => {
    e.preventDefault();
    const isMexc = targetExchange === 'mexc';
    const apiKey = isMexc ? mexcKey : binanceKey;
    const apiSecret = isMexc ? mexcSecret : binanceSecret;
    const setBusy = isMexc ? setVerifyingMexc : setVerifyingBinance;
    const setMsg = isMexc ? setMexcMsg : setBinanceMsg;

    setBusy(true);
    setMsg(null);
    try {
      const resp = await fetch('/api/exchanges/verify', {
        method: 'POST',
        headers: buildHeaders(),
        body: JSON.stringify({ exchange: targetExchange, apiKey, apiSecret, saveEncrypted: true }),
      });
      const json = (await resp.json()) as {
        ok: boolean;
        authRequired?: boolean;
        requiresSetup?: boolean;
        error?: string;
        savedToSupabase?: boolean;
        saveError?: string;
        verification?: {
          totalWalletBalance: number;
          canTrade: boolean;
          ipRestricted?: boolean;
          serverEgressIp?: string | null;
          capabilities?: { executionSupported?: boolean; diagnosticNote?: string };
        };
      };
      if (resp.status === 401) {
        onAuthRequired?.(json.requiresSetup, json.error);
        return;
      }
      if (!json.ok) {
        setMsg({ ok: false, text: json.error ?? `فشل التحقق من مفاتيح ${targetExchange.toUpperCase()}.` });
      } else {
        const ipNote = json.verification?.serverEgressIp
          ? ` | IP الخادم: ${json.verification.serverEgressIp}`
          : '';
        const capNote =
          isMexc && json.verification?.capabilities?.executionSupported === false
            ? ' | تنبيه: تنفيذ OpenAPI مقيّد حالياً؛ التداول الورقي وML نشطان.'
            : '';
        setMsg({
          ok: true,
          text: `تم ربط ${targetExchange.toUpperCase()} بنجاح! الرصيد: ${json.verification?.totalWalletBalance.toFixed(2)} USDT${ipNote}${capNote}${
            json.savedToSupabase
              ? ' — تم حفظ المفاتيح مشفرة.'
              : json.saveError
                ? ` (${json.saveError})`
                : ''
          }`,
        });
        if (isMexc) {
          setMexcKey('');
          setMexcSecret('');
        } else {
          setBinanceKey('');
          setBinanceSecret('');
        }
        await onRefresh();
      }
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : 'خطأ في الاتصال' });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaveMsg(null);
    try {
      const resp = await fetch('/api/settings', {
        method: 'POST',
        headers: buildHeaders(),
        body: JSON.stringify({ exchange: exchangeId, ...form }),
      });
      const json = (await resp.json()) as {
        ok: boolean;
        authRequired?: boolean;
        requiresSetup?: boolean;
        error?: string;
      };
      if (resp.status === 401) {
        onAuthRequired?.(json.requiresSetup, json.error);
        return;
      }
      if (!json.ok) {
        setSaveMsg(`تعذر الحفظ: ${json.error}`);
      } else {
        setIsDirty(false);
        setPrevSerializedSettings(JSON.stringify(form));
        setSaveMsg(`تم حفظ إعدادات المخاطر والاستراتيجية لمنصة ${exchangeLabel} بنجاح.`);
        await onRefresh();
      }
    } catch (err) {
      setSaveMsg(err instanceof Error ? err.message : 'خطأ في الحفظ');
    } finally {
      setSaving(false);
    }
  };

  const handleEnablePush = async () => {
    setPushStatus(null);
    try {
      if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
        setPushStatus('المتصفح الحالي لا يدعم إشعارات Web Push.');
        return;
      }
      const vapidPub = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
      if (!vapidPub) {
        setPushStatus('مفتاح NEXT_PUBLIC_VAPID_PUBLIC_KEY غير مهيأ في البيئة.');
        return;
      }
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        setPushStatus('تم رفض إذن الإشعارات من المتصفح.');
        return;
      }
      const reg = await navigator.serviceWorker.ready;
      const keyBytes = urlBase64ToUint8Array(vapidPub);
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: keyBytes.buffer as ArrayBuffer,
      });
      const subJson = sub.toJSON();
      const resp = await fetch('/api/push', {
        method: 'POST',
        headers: buildHeaders(),
        body: JSON.stringify({
          action: 'SUBSCRIBE',
          subscription: {
            endpoint: subJson.endpoint,
            keys: subJson.keys,
          },
        }),
      });
      const resJson = (await resp.json()) as {
        ok: boolean;
        authRequired?: boolean;
        requiresSetup?: boolean;
        error?: string;
      };
      if (resp.status === 401) {
        onAuthRequired?.(resJson.requiresSetup, resJson.error);
        return;
      }
      setPushStatus(
        resJson.ok ? 'تم تفعيل إشعارات Web Push الحقيقية بنجاح.' : `خطأ: ${resJson.error}`
      );
    } catch (err) {
      setPushStatus(err instanceof Error ? err.message : 'تعذر تفعيل الإشعارات');
    }
  };

  const handleTestPush = async () => {
    const resp = await fetch('/api/push', {
      method: 'POST',
      headers: buildHeaders(),
      body: JSON.stringify({ action: 'TEST' }),
    });
    const json = (await resp.json()) as {
      ok: boolean;
      pushSentCount?: number;
      authRequired?: boolean;
      requiresSetup?: boolean;
      error?: string;
    };
    if (resp.status === 401) {
      onAuthRequired?.(json.requiresSetup, json.error);
      return;
    }
    setPushStatus(
      json.ok
        ? `تم إرسال إشعار اختبار فعلي (${json.pushSentCount ?? 0} جهاز).`
        : `تعذر الإرسال: ${json.error}`
    );
  };

  const binanceMasked =
    data.connectionsSummary?.binance?.api_key_masked ?? (exchangeId === 'binance' ? data.maskedKey : undefined);
  const mexcMasked =
    data.connectionsSummary?.mexc?.api_key_masked ?? (exchangeId === 'mexc' ? data.maskedKey : undefined);

  return (
    <div className="space-y-4 pb-6">
      {/* 1. Binance USD-M Futures API Connection */}
      <form
        onSubmit={(e) => void handleVerifyExchange('binance', e)}
        className="glass-card rounded-2xl p-4 space-y-3"
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <KeyRound className="w-5 h-5 text-[#F3BA2F]" />
            <div>
              <h2 className="text-sm sm:text-base font-bold text-white">ربط حساب Binance USDⓈ-M Futures</h2>
              <p className="text-[11px] text-slate-400">
                تشفير AES-256-GCM مستقل · يرفض صلاحية السحب تلقائياً
              </p>
            </div>
          </div>
          {binanceMasked && (
            <span dir="ltr" className="text-[11px] font-mono text-emerald-300">
              {binanceMasked}
            </span>
          )}
        </div>

        <div className="space-y-2">
          <input
            type="text"
            value={binanceKey}
            onChange={(e) => setBinanceKey(e.target.value)}
            placeholder="Binance Futures API Key"
            dir="ltr"
            required
            className="w-full rounded-xl bg-slate-950/80 border border-slate-800 px-3 py-2.5 text-xs text-white font-mono focus:outline-none focus:border-emerald-400"
          />
          <input
            type="password"
            value={binanceSecret}
            onChange={(e) => setBinanceSecret(e.target.value)}
            placeholder="Binance Futures API Secret"
            dir="ltr"
            required
            className="w-full rounded-xl bg-slate-950/80 border border-slate-800 px-3 py-2.5 text-xs text-white font-mono focus:outline-none focus:border-emerald-400"
          />
        </div>

        {binanceMsg && (
          <div
            className={`rounded-xl p-2.5 text-xs border ${
              binanceMsg.ok
                ? 'bg-emerald-950/50 border-emerald-500/40 text-emerald-200'
                : 'bg-rose-950/50 border-rose-500/40 text-rose-200'
            }`}
          >
            {binanceMsg.text}
          </div>
        )}

        <button
          type="submit"
          disabled={verifyingBinance}
          className="w-full flex items-center justify-center gap-2 rounded-xl bg-emerald-500/20 border border-emerald-400/40 py-2.5 text-xs font-bold text-emerald-200 hover:bg-emerald-500/30 min-h-[44px]"
        >
          <ShieldCheck className="w-4 h-4" />
          <span>{verifyingBinance ? 'جاري التحقق من Binance...' : 'فحص وحفظ مفتاح Binance'}</span>
        </button>
      </form>

      {/* 2. MEXC Futures API Connection */}
      <form
        onSubmit={(e) => void handleVerifyExchange('mexc', e)}
        className="glass-card-cyan rounded-2xl p-4 space-y-3"
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <KeyRound className="w-5 h-5 text-sky-400" />
            <div>
              <h2 className="text-sm sm:text-base font-bold text-white">ربط حساب MEXC Futures</h2>
              <p className="text-[11px] text-slate-400">
                تشفير مستقل · فحص قدرات OpenAPI ومضاعفات العقود تلقائياً
              </p>
            </div>
          </div>
          {mexcMasked && (
            <span dir="ltr" className="text-[11px] font-mono text-sky-300">
              {mexcMasked}
            </span>
          )}
        </div>

        <div className="space-y-2">
          <input
            type="text"
            value={mexcKey}
            onChange={(e) => setMexcKey(e.target.value)}
            placeholder="MEXC Futures API Key"
            dir="ltr"
            required
            className="w-full rounded-xl bg-slate-950/80 border border-slate-800 px-3 py-2.5 text-xs text-white font-mono focus:outline-none focus:border-sky-400"
          />
          <input
            type="password"
            value={mexcSecret}
            onChange={(e) => setMexcSecret(e.target.value)}
            placeholder="MEXC Futures API Secret"
            dir="ltr"
            required
            className="w-full rounded-xl bg-slate-950/80 border border-slate-800 px-3 py-2.5 text-xs text-white font-mono focus:outline-none focus:border-sky-400"
          />
        </div>

        {mexcMsg && (
          <div
            className={`rounded-xl p-2.5 text-xs border ${
              mexcMsg.ok
                ? 'bg-sky-950/60 border-sky-400/40 text-sky-200'
                : 'bg-rose-950/50 border-rose-500/40 text-rose-200'
            }`}
          >
            {mexcMsg.text}
          </div>
        )}

        <button
          type="submit"
          disabled={verifyingMexc}
          className="w-full flex items-center justify-center gap-2 rounded-xl bg-[#1972ff]/25 border border-sky-400/45 py-2.5 text-xs font-bold text-sky-200 hover:bg-[#1972ff]/35 min-h-[44px]"
        >
          <ShieldCheck className="w-4 h-4" />
          <span>{verifyingMexc ? 'جاري التحقق من MEXC...' : 'فحص وحفظ مفتاح MEXC'}</span>
        </button>
      </form>

      {/* 3. Exchange-Scoped Risk Engine & Strategy Controls */}
      <form onSubmit={handleSaveSettings} className="glass-card-cyan rounded-2xl p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <SlidersHorizontal className="w-5 h-5 text-cyan-400" />
            <h3 className="text-sm sm:text-base font-bold text-white">
              إعدادات المخاطر والاستراتيجية ({exchangeLabel})
            </h3>
          </div>
          <span className="text-[11px] text-slate-400">مستقلة لكل منصة</span>
        </div>

        <div className="grid grid-cols-2 gap-3 text-xs">
          <label className="space-y-1">
            <span className="text-slate-300">المخاطرة لكل صفقة (%)</span>
            <input
              type="number"
              step="0.1"
              min="0.1"
              max="5"
              value={form.maxRiskPerTradePct}
              onChange={(e) => updateForm({ maxRiskPerTradePct: Number(e.target.value) })}
              className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-white font-mono"
            />
          </label>
          <label className="space-y-1">
            <span className="text-slate-300">الحد الأقصى للخسارة اليومية (%)</span>
            <input
              type="number"
              step="0.5"
              min="0.5"
              max="25"
              value={form.maxDailyLossPct}
              onChange={(e) => updateForm({ maxDailyLossPct: Number(e.target.value) })}
              className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-white font-mono"
            />
          </label>
          <label className="space-y-1">
            <span className="text-slate-300">سقف الرافعة المالية (x)</span>
            <input
              type="number"
              min="1"
              max="125"
              value={form.maxLeveragePolicy}
              onChange={(e) => updateForm({ maxLeveragePolicy: Number(e.target.value) })}
              className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-white font-mono"
            />
          </label>
          <label className="space-y-1">
            <span className="text-slate-300">أقصى صفقات مفتوحة</span>
            <input
              type="number"
              min="1"
              max="10"
              value={form.maxOpenPositions}
              onChange={(e) => updateForm({ maxOpenPositions: Number(e.target.value) })}
              className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-white font-mono"
            />
          </label>
          <label className="space-y-1">
            <span className="text-slate-300">أدنى احتمال ML معاير</span>
            <input
              type="number"
              step="0.01"
              min="0.45"
              max="0.95"
              value={form.minMlProbability}
              onChange={(e) => updateForm({ minMlProbability: Number(e.target.value) })}
              className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-white font-mono"
            />
          </label>
          <label className="space-y-1">
            <span className="text-slate-300">أدنى عائد/مخاطرة بعد الرسوم</span>
            <input
              type="number"
              step="0.1"
              min="1.0"
              max="5.0"
              value={form.minNetRr}
              onChange={(e) => updateForm({ minNetRr: Number(e.target.value) })}
              className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-white font-mono"
            />
          </label>
        </div>

        <div className="space-y-2 pt-1 text-xs">
          <label className="flex items-center justify-between rounded-xl bg-slate-900/60 border border-slate-800 px-3 py-2.5">
            <span>تفعيل Liquidity Reversal (Sweep + Reclaim)</span>
            <input
              type="checkbox"
              checked={form.enableLiquidityReversal}
              onChange={(e) => updateForm({ enableLiquidityReversal: e.target.checked })}
              className="h-4 w-4 accent-emerald-500"
            />
          </label>
          <label className="flex items-center justify-between rounded-xl bg-slate-900/60 border border-slate-800 px-3 py-2.5">
            <span>تفعيل Momentum Harvest</span>
            <input
              type="checkbox"
              checked={form.enableMomentumHarvest}
              onChange={(e) => updateForm({ enableMomentumHarvest: e.target.checked })}
              className="h-4 w-4 accent-emerald-500"
            />
          </label>
          <label className="flex items-center justify-between rounded-xl bg-slate-900/60 border border-slate-800 px-3 py-2.5">
            <span>أولوية اختيارية للعملات منخفضة السعر الاسمي (PEPE/SHIB/BONK)</span>
            <input
              type="checkbox"
              checked={form.preferLowNominalPrice}
              onChange={(e) => updateForm({ preferLowNominalPrice: e.target.checked })}
              className="h-4 w-4 accent-emerald-500"
            />
          </label>
        </div>

        {saveMsg && (
          <div className="rounded-xl bg-cyan-950/50 border border-cyan-500/30 p-2.5 text-xs text-cyan-200">
            {saveMsg}
          </div>
        )}

        <button
          type="submit"
          disabled={saving}
          className="w-full flex items-center justify-center gap-2 rounded-xl bg-cyan-500/20 border border-cyan-400/40 py-2.5 text-xs font-bold text-cyan-200 hover:bg-cyan-500/30 min-h-[44px]"
        >
          <Save className="w-4 h-4" />
          <span>{saving ? 'جاري الحفظ...' : `حفظ إعدادات ${exchangeLabel}`}</span>
        </button>
      </form>

      {/* Web Push & PWA Install Card */}
      <div className="glass-card rounded-2xl p-4 space-y-3">
        <div className="flex items-center gap-2">
          <Bell className="w-5 h-5 text-emerald-400" />
          <h3 className="text-sm font-bold text-white">إشعارات Web Push وتطبيق الجوال (PWA)</h3>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <button
            type="button"
            onClick={handleEnablePush}
            className="rounded-xl bg-emerald-500/15 border border-emerald-400/30 py-2.5 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/25 min-h-[44px]"
          >
            تفعيل الإشعارات
          </button>
          <button
            type="button"
            onClick={handleTestPush}
            className="rounded-xl bg-slate-800/80 border border-slate-700 py-2.5 text-xs font-semibold text-slate-200 hover:bg-slate-800 min-h-[44px]"
          >
            إرسال إشعار تجريبي
          </button>
        </div>

        {pushStatus && <p className="text-xs text-cyan-300">{pushStatus}</p>}

        {!isInstalled && (isInstallable || isIOS) && (
          <button
            type="button"
            onClick={() => (isInstallable ? void install() : setShowIosHelp(!showIosHelp))}
            className="w-full flex items-center justify-center gap-2 rounded-xl bg-emerald-500/20 border border-emerald-400/40 py-2.5 text-xs font-bold text-emerald-200 min-h-[44px]"
          >
            <Download className="w-4 h-4" />
            <span>تثبيت NIZAR QUANT SCALPER كتطبيق PWA</span>
          </button>
        )}

        {showIosHelp && (
          <p className="text-xs text-slate-300 bg-slate-900/70 rounded-xl p-2.5 border border-slate-800">
            على iPhone / iPad: اضغط على زر المشاركة (Share) في Safari ثم اختر «إضافة إلى الشاشة الرئيسية».
          </p>
        )}
      </div>

      {/* Emergency Stop Control */}
      <div className="rounded-2xl bg-rose-950/35 border border-rose-500/40 p-4 space-y-2.5">
        <div className="flex items-center gap-2 text-rose-300">
          <ShieldAlert className="w-5 h-5" />
          <h3 className="text-sm font-bold">إيقاف الطوارئ ({exchangeLabel} فقط)</h3>
        </div>
        <p className="text-xs text-rose-200/80">
          يوقف التداول الآلي الحقيقي ويغلق جميع الصفقات المفتوحة على منصة {exchangeLabel} فقط دون التأثير على المنصة الأخرى.
        </p>
        <button
          type="button"
          onClick={() => void onEmergencyStop()}
          className="w-full flex items-center justify-center gap-2 rounded-xl bg-rose-600/80 hover:bg-rose-600 py-2.5 text-xs font-bold text-white min-h-[44px]"
        >
          <OctagonAlert className="w-4 h-4" />
          <span>تنفيذ الإيقاف الطارئ على {exchangeLabel}</span>
        </button>
      </div>
    </div>
  );
}
