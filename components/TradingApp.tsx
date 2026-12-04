'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  BarChart3,
  Download,
  FileText,
  Home,
  Lock,
  LogOut,
  Menu,
  Pause,
  Play,
  RefreshCw,
  Settings,
  ShieldAlert,
  ShieldCheck,
  TrendingUp,
  WifiOff,
  X,
} from 'lucide-react';
import { useOnlineStatus, usePWAInstall } from '@/hooks/usePWAInstall';
import { BullBackdropSvg } from './BullBackdropSvg';
import { DashboardHome } from './DashboardHome';
import { HistoryView } from './HistoryView';
import { SettingsView } from './SettingsView';
import { StatsMlView } from './StatsMlView';
import { resolveCanonicalSettings } from '@/engine/config/defaults';
import type { DashboardData, ExchangeId } from './types';

type ActiveTab = 'home' | 'stats' | 'history' | 'settings';

function createInitialDashboard(exchangeId: ExchangeId): DashboardData {
  return {
    source: 'init',
    exchangeId,
    engineOnline: false,
    engineState: 'STOPPED',
    binancePublicConnected: false,
    exchangePublicConnected: false,
    account: {
      exchangeId,
      connected: false,
      canTrade: false,
      canWithdraw: false,
      feeTier: 0,
      totalWalletBalance: 0,
      availableBalance: 0,
      totalUnrealizedProfit: 0,
      totalMarginBalance: 0,
      totalMaintMargin: 0,
      totalInitialMargin: 0,
      sessionRealizedPnl: 0,
      cumulativeRealizedPnl: 0,
      lastSyncedAt: 0,
    },
    settings: resolveCanonicalSettings(),
    openPositions: [],
    bestOpportunity: null,
    tradeHistory: [],
    mlModels: [],
  };
}

function ExchangeMark({ exchangeId }: { exchangeId: ExchangeId }) {
  if (exchangeId === 'mexc') {
    return (
      <div className="flex flex-col items-center justify-center shrink-0">
        <svg viewBox="0 0 32 32" className="w-6 h-6 sm:w-7 sm:h-7" aria-hidden="true">
          <path
            d="M4 23 L11.5 9 L16 17.5 L20.5 9 L28 23 L23 23 L20.5 18 L16 25 L11.5 18 L9 23 Z"
            fill="#1972FF"
          />
        </svg>
        <span className="text-[9px] font-bold tracking-wider text-sky-400 font-[family-name:var(--font-jakarta)] whitespace-nowrap">
          MEXC
        </span>
      </div>
    );
  }
  return (
    <div className="flex flex-col items-center justify-center shrink-0">
      <svg viewBox="0 0 32 32" className="w-6 h-6 sm:w-7 sm:h-7" aria-hidden="true">
        <path
          d="M16 3 L21.5 8.5 L18.7 11.3 L16 8.6 L13.3 11.3 L10.5 8.5 Z M7.5 11.5 L10.3 14.3 L7.5 17.1 L4.7 14.3 Z M24.5 11.5 L27.3 14.3 L24.5 17.1 L21.7 14.3 Z M16 11.8 L20.2 16 L16 20.2 L11.8 16 Z M16 23.4 L18.7 20.7 L21.5 23.5 L16 29 L10.5 23.5 L13.3 20.7 Z"
          fill="#F3BA2F"
        />
      </svg>
      <span className="text-[9px] font-bold tracking-wider text-[#F3BA2F] font-[family-name:var(--font-jakarta)] whitespace-nowrap">
        BINANCE
      </span>
    </div>
  );
}

export function TradingApp() {
  const [selectedExchange, setSelectedExchange] = useState<ExchangeId>('binance');
  const [dataByExchange, setDataByExchange] = useState<Record<ExchangeId, DashboardData>>({
    binance: createInitialDashboard('binance'),
    mexc: createInitialDashboard('mexc'),
  });
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<ActiveTab>('home');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [showOpportunityModal, setShowOpportunityModal] = useState(false);
  const [showPositionsModal, setShowPositionsModal] = useState(false);
  const [showStartConfirm, setShowStartConfirm] = useState(false);
  const [controlBusy, setControlBusy] = useState(false);
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);

  const [sessionToken, setSessionToken] = useState<string | null>(null);
  const sessionTokenRef = React.useRef<string | null>(null);
  const [authLocked, setAuthLocked] = useState(false);
  const [authEnforced, setAuthEnforced] = useState(false);
  const [requiresSetup, setRequiresSetup] = useState(false);
  const [passcodeInput, setPasscodeInput] = useState('');
  const [passcodeConfirm, setPasscodeConfirm] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const isOnline = useOnlineStatus();
  const { isInstallable, isInstalled, install } = usePWAInstall();

  const data = dataByExchange[selectedExchange];
  const isMexc = selectedExchange === 'mexc';
  const exchangeLabel = isMexc ? 'MEXC' : 'Binance';

  const buildApiHeaders = useCallback((withJson = false): Record<string, string> => {
    const token = sessionTokenRef.current;
    return {
      ...(withJson ? { 'Content-Type': 'application/json' } : {}),
      'X-Requested-With': 'XMLHttpRequest',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  }, []);

  const handleAuthRequired = useCallback((setupFlag?: boolean, errMsg?: string) => {
    sessionTokenRef.current = null;
    setSessionToken(null);
    setAuthEnforced(true);
    setAuthLocked(true);
    if (setupFlag !== undefined) setRequiresSetup(setupFlag);
    if (errMsg) setAuthError(errMsg);
  }, []);

  const fetchDashboard = useCallback(async (targetExchange: ExchangeId = selectedExchange) => {
    try {
      const resp = await fetch(`/api/dashboard?exchange=${targetExchange}`, {
        cache: 'no-store',
        headers: buildApiHeaders(false),
      });
      if (resp.status === 401) {
        const errJson = (await resp.json().catch(() => ({}))) as {
          requiresSetup?: boolean;
          error?: string;
        };
        handleAuthRequired(errJson.requiresSetup, errJson.error);
        return;
      }
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const json = (await resp.json()) as DashboardData;
      setDataByExchange((prev) => ({
        ...prev,
        [targetExchange]: json,
      }));
      setAuthLocked(false);
      setFetchError(null);
    } catch (err) {
      setFetchError(err instanceof Error ? err.message : 'تعذر تحديث بيانات المحرك');
    } finally {
      setLoading(false);
    }
  }, [buildApiHeaders, handleAuthRequired, selectedExchange]);

  useEffect(() => {
    void fetch('/api/auth/session', { cache: 'no-store' })
      .then((r) => r.json())
      .then((s: { authEnforced?: boolean; authenticated?: boolean; requiresSetup?: boolean }) => {
        if (s.authEnforced) {
          setAuthEnforced(true);
          if (!s.authenticated && !sessionTokenRef.current) {
            setRequiresSetup(Boolean(s.requiresSetup));
            setAuthLocked(true);
          }
        }
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (authLocked) return;
    const initial = setTimeout(() => {
      void fetchDashboard(selectedExchange);
    }, 0);
    const timer = setInterval(() => {
      void fetchDashboard(selectedExchange);
    }, 8000);
    return () => {
      clearTimeout(initial);
      clearInterval(timer);
    };
  }, [authLocked, fetchDashboard, selectedExchange]);

  useEffect(() => {
    if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => undefined);
    }
  }, []);

  const handleSessionSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    if (requiresSetup && passcodeInput !== passcodeConfirm) {
      setAuthError('كلمتا المرور غير متطابقتين.');
      return;
    }
    setAuthBusy(true);
    try {
      const resp = await fetch('/api/auth/session', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({
          action: requiresSetup ? 'CLAIM' : 'LOGIN',
          passcode: passcodeInput,
        }),
      });
      const json = (await resp.json()) as {
        ok: boolean;
        sessionToken?: string;
        requiresSetup?: boolean;
        error?: string;
      };
      if (!resp.ok || !json.ok || !json.sessionToken) {
        setAuthError(json.error ?? 'فشل التحقق من رمز المشغل.');
        if (json.requiresSetup !== undefined) setRequiresSetup(json.requiresSetup);
        return;
      }
      sessionTokenRef.current = json.sessionToken;
      setSessionToken(json.sessionToken);
      setAuthLocked(false);
      setAuthEnforced(true);
      setRequiresSetup(false);
      setPasscodeInput('');
      setPasscodeConfirm('');
      setAuthError(null);
      setLoading(true);
      await fetchDashboard(selectedExchange);
    } catch {
      setAuthError('تعذر الاتصال بخادم المصادقة.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLogoutSession = async () => {
    try {
      await fetch('/api/auth/session', {
        method: 'DELETE',
        headers: buildApiHeaders(false),
      });
    } catch {
      // ignore network failure on local lock
    }
    sessionTokenRef.current = null;
    setSessionToken(null);
    setDrawerOpen(false);
    setAuthLocked(true);
    setAuthError('تم قفل الجلسة بأمان.');
  };

  const handleSwitchExchange = (next: ExchangeId) => {
    if (next === selectedExchange) return;
    if ((dataByExchange[next].topCandidates?.length ?? 0) === 0) {
      setLoading(true);
    }
    setActionFeedback(null);
    setFetchError(null);
    setSelectedExchange(next);
  };

  const isTradingActive =
    data.settings.tradingEnabled && !data.settings.emergencyStop && data.engineState === 'TRADING';

  const handleEngineControl = async (
    action: 'START_TRADING' | 'STOP_TRADING' | 'EMERGENCY_STOP'
  ) => {
    setControlBusy(true);
    setActionFeedback(null);
    try {
      const resp = await fetch('/api/engine/control', {
        method: 'POST',
        headers: buildApiHeaders(true),
        body: JSON.stringify({ exchange: selectedExchange, action }),
      });
      const json = (await resp.json()) as {
        ok: boolean;
        requiresSetup?: boolean;
        error?: string;
        warning?: string;
      };
      if (resp.status === 401) {
        handleAuthRequired(json.requiresSetup, json.error);
        return;
      }
      if (!json.ok) {
        setActionFeedback(json.error ?? `تعذر تغيير حالة محرك ${exchangeLabel}`);
      } else if (json.warning) {
        setActionFeedback(json.warning);
      } else {
        setActionFeedback(
          action === 'START_TRADING'
            ? `تم تفعيل التداول الحقيقي على ${exchangeLabel}.`
            : action === 'STOP_TRADING'
              ? `تم إيقاف فتح الصفقات الجديدة على ${exchangeLabel}.`
              : `تم تفعيل الإيقاف الطارئ على ${exchangeLabel}.`
        );
      }
      await fetchDashboard(selectedExchange);
    } catch (err) {
      setActionFeedback(err instanceof Error ? err.message : 'خطأ في الاتصال');
    } finally {
      setControlBusy(false);
      setShowStartConfirm(false);
    }
  };

  const handleClosePosition = async (symbol: string) => {
    const resp = await fetch('/api/engine/control', {
      method: 'POST',
      headers: buildApiHeaders(true),
      body: JSON.stringify({ exchange: selectedExchange, action: 'CLOSE_POSITION', symbol }),
    });
    const json = (await resp.json()) as { ok: boolean; requiresSetup?: boolean; error?: string };
    if (resp.status === 401) {
      handleAuthRequired(json.requiresSetup, json.error);
      return;
    }
    if (!json.ok) {
      setActionFeedback(json.error ?? 'فشل إغلاق الصفقة');
    }
    await fetchDashboard(selectedExchange);
  };

  const isReadyToTrade = data.engineState === 'READY' || Boolean(data.readiness?.isReadyToTrade);

  const connectionLabel = isTradingActive
    ? 'يتداول الآن'
    : isReadyToTrade
      ? 'جاهز للتداول'
      : data.account.connected
        ? 'متصل (فحص)'
        : data.binancePublicConnected || data.exchangePublicConnected
          ? 'فحص عام'
          : 'غير متصل';

  const connectionTextTone =
    isTradingActive || isReadyToTrade
      ? isMexc
        ? 'text-sky-300'
        : 'text-emerald-300'
      : data.account.connected || data.binancePublicConnected || data.exchangePublicConnected
        ? 'text-cyan-200'
        : 'text-rose-300';

  const otherExchange: ExchangeId = isMexc ? 'binance' : 'mexc';
  const otherSummary = data.exchangesSummary?.[otherExchange];

  const activeNavColor = isMexc ? 'text-sky-400' : 'text-emerald-400';
  const activeNavBarColor = isMexc ? 'bg-sky-400' : 'bg-emerald-400';

  if (authLocked) {
    return (
      <div className="min-h-screen bg-[#03080b] text-slate-50 flex items-center justify-center p-4">
        <BullBackdropSvg exchangeId={selectedExchange} />
        <form
          onSubmit={(e) => void handleSessionSubmit(e)}
          className="relative z-10 w-full max-w-sm glass-card-cyan rounded-2xl p-6 space-y-4 border border-cyan-500/30 shadow-2xl"
        >
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-xl bg-emerald-500/15 border border-emerald-400/35 flex items-center justify-center text-emerald-300 shrink-0">
              {requiresSetup ? <ShieldCheck className="w-6 h-6" /> : <Lock className="w-6 h-6" />}
            </div>
            <div>
              <h1 className="text-base font-extrabold text-white">NIZAR QUANT SCALPER</h1>
              <p className="text-xs text-slate-400">
                {requiresSetup
                  ? 'إعداد رمز المشغل لأول مرة'
                  : 'بوابة المشغل الآمنة — Binance & MEXC'}
              </p>
            </div>
          </div>

          <p className="text-xs text-slate-300 leading-relaxed">
            {requiresSetup
              ? 'قم بتعيين كلمة مرور خاصة بالمشغل (8 أحرف فأكثر) لحماية مفاتيح API وأوامر التداول الحقيقي.'
              : 'أدخل رمز الدخول للوصول إلى لوحة التحكم وإدارة محركات التداول.'}
          </p>

          <div className="space-y-2.5">
            <input
              type="password"
              value={passcodeInput}
              onChange={(e) => setPasscodeInput(e.target.value)}
              placeholder={requiresSetup ? 'كلمة مرور المشغل الجديدة (8+ أحرف)' : 'رمز الدخول (Passcode)'}
              dir="ltr"
              autoComplete="current-password"
              required
              minLength={requiresSetup ? 8 : 1}
              className="w-full rounded-xl bg-slate-950/85 border border-slate-700 px-3.5 py-2.5 text-sm text-white font-mono focus:outline-none focus:border-emerald-400"
            />
            {requiresSetup && (
              <input
                type="password"
                value={passcodeConfirm}
                onChange={(e) => setPasscodeConfirm(e.target.value)}
                placeholder="تأكيد كلمة مرور المشغل"
                dir="ltr"
                autoComplete="new-password"
                required
                minLength={8}
                className="w-full rounded-xl bg-slate-950/85 border border-slate-700 px-3.5 py-2.5 text-sm text-white font-mono focus:outline-none focus:border-emerald-400"
              />
            )}
          </div>

          {authError && (
            <div className="rounded-xl bg-rose-950/60 border border-rose-500/40 p-2.5 text-xs text-rose-200">
              {authError}
            </div>
          )}

          <button
            type="submit"
            disabled={authBusy}
            className="w-full rounded-xl bg-gradient-to-r from-emerald-400 to-cyan-500 py-3 text-xs font-extrabold text-slate-950 hover:opacity-95 disabled:opacity-50 min-h-[44px]"
          >
            {authBusy
              ? 'جاري التحقق...'
              : requiresSetup
                ? 'حفظ رمز الحماية والدخول'
                : 'فتح لوحة التحكم'}
          </button>
        </form>
      </div>
    );
  }

  return (
    <div
      data-exchange={selectedExchange}
      className={`relative min-h-screen text-slate-50 flex flex-col transition-colors duration-300 ${
        isMexc ? 'bg-[#030712]' : 'bg-[#03080b]'
      }`}
    >
      <BullBackdropSvg exchangeId={selectedExchange} />

      {/* Offline Banner */}
      {!isOnline && (
        <div className="fixed top-2 left-1/2 -translate-x-1/2 z-50 flex items-center gap-2 rounded-lg bg-amber-600/95 px-3 py-1 text-xs font-semibold text-white shadow-lg">
          <WifiOff className="w-3.5 h-3.5" />
          <span>لا يوجد اتصال بالإنترنت</span>
        </div>
      )}

      {/* Main Responsive Shell Container */}
      <div className="relative z-10 w-full max-w-lg lg:max-w-5xl mx-auto px-3.5 sm:px-6 pt-3 pb-28 flex-1">
        {/* =================================================================
            TOP BAR: Menu + Status | Brand Wordmark | Exchange Switch & Crest
           ================================================================= */}
        <header className="flex items-center justify-between gap-2 pb-2.5">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              aria-label="القائمة الجانبية"
              onClick={() => setDrawerOpen(true)}
              className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl text-slate-200 hover:bg-slate-800/60 shrink-0"
            >
              <Menu className="w-6 h-6" />
            </button>

            <span className={`text-xs font-semibold whitespace-nowrap shrink-0 ${connectionTextTone}`}>
              {connectionLabel}
            </span>
          </div>

          <div className="flex items-center gap-2 min-w-0">
            <div className="text-left leading-none" dir="ltr">
              <div className="text-sm sm:text-lg font-extrabold tracking-tight text-white font-[family-name:var(--font-jakarta)] whitespace-nowrap">
                NIZAR QUANT
              </div>
              <div
                className={`text-sm sm:text-lg font-extrabold tracking-wide font-[family-name:var(--font-jakarta)] leading-none ${
                  isMexc ? 'text-sky-400' : 'text-emerald-400'
                }`}
              >
                SCALPER
              </div>
              <div className="hidden sm:block text-[9px] text-slate-300/80 tracking-wide mt-0.5">
                Multi-Exchange Adaptive Futures Engine
              </div>
            </div>
            <div
              className={`w-8 h-8 rounded-lg border flex items-center justify-center shrink-0 ${
                isMexc
                  ? 'bg-[#1972ff]/20 border-sky-400/35 text-sky-400'
                  : 'bg-emerald-500/15 border-emerald-400/30 text-emerald-400'
              }`}
            >
              <TrendingUp className="w-5 h-5" />
            </div>
          </div>

          <ExchangeMark exchangeId={selectedExchange} />
        </header>

        {/* Seamless Exchange Switcher Toolbar + Background Engine Status */}
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3 mb-1 border-b border-slate-800/70">
          <div
            role="tablist"
            aria-label="تبديل منصة التداول"
            className="inline-flex items-center gap-1 p-1 rounded-xl bg-slate-900/85 border border-slate-800"
          >
            <button
              type="button"
              role="tab"
              aria-selected={selectedExchange === 'binance'}
              onClick={() => handleSwitchExchange('binance')}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-colors whitespace-nowrap shrink-0 min-h-[36px] ${
                selectedExchange === 'binance'
                  ? 'bg-[#F3BA2F]/20 text-[#F3BA2F] border border-[#F3BA2F]/45'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              Binance USD-M
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={selectedExchange === 'mexc'}
              onClick={() => handleSwitchExchange('mexc')}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-colors whitespace-nowrap shrink-0 min-h-[36px] ${
                selectedExchange === 'mexc'
                  ? 'bg-[#1972ff]/25 text-sky-300 border border-sky-400/45'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              MEXC Futures
            </button>
          </div>

          <div className="text-[11px] text-slate-400 flex items-center gap-1.5 tabular-nums">
            <span>{otherExchange === 'mexc' ? 'MEXC' : 'Binance'} بالخلفية:</span>
            <span className="text-slate-200 font-semibold">
              {otherSummary?.state ?? 'SCANNING'}
            </span>
            <span aria-hidden="true">·</span>
            <span className="text-cyan-300">
              ورقي {otherSummary ? otherSummary.paperWalletBalance.toFixed(0) : '1000'} USDT
            </span>
          </div>
        </div>

        {/* Action Feedback / Real Error Banner */}
        {(actionFeedback || fetchError || data.account.error || data.engineAuthMessage) && (
          <div className="mb-3 rounded-xl bg-slate-900/85 border border-cyan-500/30 px-3 py-2 text-xs text-slate-200 flex items-center justify-between gap-2">
            <span>{actionFeedback || fetchError || data.engineAuthMessage || data.account.error}</span>
            <button
              type="button"
              onClick={() => {
                setActionFeedback(null);
                setFetchError(null);
              }}
              className="text-slate-400 hover:text-white p-1"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Active View Content */}
        {activeTab === 'home' && (
          <DashboardHome
            exchangeId={selectedExchange}
            data={data}
            loading={loading}
            onOpenPositions={() => setShowPositionsModal(true)}
            onOpenStats={() => setActiveTab('stats')}
            onInspectOpportunity={() => setShowOpportunityModal(true)}
            onOpenSettings={() => setActiveTab('settings')}
            onOpenHistory={() => setActiveTab('history')}
          />
        )}

        {activeTab === 'stats' && (
          <StatsMlView
            exchangeId={selectedExchange}
            data={data}
            sessionToken={sessionToken}
            onAuthRequired={handleAuthRequired}
            onRefresh={() => fetchDashboard(selectedExchange)}
          />
        )}

        {activeTab === 'history' && (
          <HistoryView
            exchangeId={selectedExchange}
            data={data}
            onClosePosition={handleClosePosition}
          />
        )}

        {activeTab === 'settings' && (
          <SettingsView
            exchangeId={selectedExchange}
            data={data}
            sessionToken={sessionToken}
            onAuthRequired={handleAuthRequired}
            onRefresh={() => fetchDashboard(selectedExchange)}
            onEmergencyStop={() => handleEngineControl('EMERGENCY_STOP')}
          />
        )}
      </div>

      {/* =================================================================
          FIXED BOTTOM NAVIGATION BAR + CENTER PLAY/STOP CIRCLE
         ================================================================= */}
      <nav
        aria-label="التنقل الرئيسي"
        className={`fixed bottom-0 left-0 right-0 z-40 backdrop-blur-xl border-t shadow-[0_-10px_35px_rgba(0,0,0,0.75)] ${
          isMexc ? 'bg-[#040a18]/95 border-[#1972ff]/30' : 'bg-[#051015]/95 border-emerald-400/20'
        }`}
      >
        <div className="max-w-lg lg:max-w-5xl mx-auto grid grid-cols-5 items-center h-[70px] px-1">
          <button
            type="button"
            onClick={() => setActiveTab('home')}
            className={`relative flex flex-col items-center justify-center min-h-[48px] text-[11px] font-semibold transition-colors whitespace-nowrap ${
              activeTab === 'home' ? activeNavColor : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Home className="w-5 h-5 mb-0.5" />
            <span>الرئيسية</span>
            {activeTab === 'home' && (
              <span className={`absolute bottom-0.5 w-8 h-0.5 rounded-full ${activeNavBarColor}`} />
            )}
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('stats')}
            className={`relative flex flex-col items-center justify-center min-h-[48px] text-[11px] font-semibold transition-colors whitespace-nowrap ${
              activeTab === 'stats' ? activeNavColor : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <BarChart3 className="w-5 h-5 mb-0.5" />
            <span>الاحصائيات</span>
            {activeTab === 'stats' && (
              <span className={`absolute bottom-0.5 w-8 h-0.5 rounded-full ${activeNavBarColor}`} />
            )}
          </button>

          {/* Center Elevated Start / Stop Trading Button */}
          <div className="flex flex-col items-center justify-center -mt-6">
            <button
              type="button"
              disabled={controlBusy}
              onClick={() => {
                if (isTradingActive) {
                  void handleEngineControl('STOP_TRADING');
                } else {
                  setShowStartConfirm(true);
                }
              }}
              aria-label={isTradingActive ? 'إيقاف التداول' : 'بدء التداول'}
              className={`w-14 h-14 rounded-full flex items-center justify-center border-2 transition-transform active:scale-95 ${
                isTradingActive
                  ? 'bg-gradient-to-br from-rose-500 to-amber-500 border-rose-300 text-white'
                  : isMexc
                    ? 'bg-gradient-to-br from-[#1972ff] to-sky-400 border-sky-200 text-white'
                    : 'bg-gradient-to-br from-emerald-400 to-cyan-500 border-emerald-200 text-slate-950'
              }`}
            >
              {isTradingActive ? (
                <Pause className="w-6 h-6 fill-current" />
              ) : (
                <Play className="w-6 h-6 fill-current ml-0.5" />
              )}
            </button>
            <span className="text-[10px] font-bold text-slate-200 mt-1 whitespace-nowrap">
              {isTradingActive ? `إيقاف ${exchangeLabel}` : `تشغيل ${exchangeLabel}`}
            </span>
          </div>

          <button
            type="button"
            onClick={() => setActiveTab('history')}
            className={`relative flex flex-col items-center justify-center min-h-[48px] text-[11px] font-semibold transition-colors whitespace-nowrap ${
              activeTab === 'history' ? activeNavColor : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <FileText className="w-5 h-5 mb-0.5" />
            <span>السجل</span>
            {activeTab === 'history' && (
              <span className={`absolute bottom-0.5 w-8 h-0.5 rounded-full ${activeNavBarColor}`} />
            )}
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('settings')}
            className={`relative flex flex-col items-center justify-center min-h-[48px] text-[11px] font-semibold transition-colors whitespace-nowrap ${
              activeTab === 'settings' ? activeNavColor : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Settings className="w-5 h-5 mb-0.5" />
            <span>الاعدادات</span>
            {activeTab === 'settings' && (
              <span className={`absolute bottom-0.5 w-8 h-0.5 rounded-full ${activeNavBarColor}`} />
            )}
          </button>
        </div>
      </nav>

      {/* =================================================================
          SLIDE-OVER DIAGNOSTICS & PWA DRAWER
         ================================================================= */}
      {drawerOpen && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex">
          <div className="w-80 max-w-[85vw] bg-[#061218] border-l border-emerald-500/25 h-full p-5 flex flex-col justify-between overflow-y-auto">
            <div className="space-y-4">
              <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                <span className="font-bold text-white">حالة النظام ({exchangeLabel})</span>
                <button
                  type="button"
                  onClick={() => setDrawerOpen(false)}
                  className="p-2 text-slate-400 hover:text-white"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="space-y-2.5 text-xs">
                <div className="flex justify-between">
                  <span className="text-slate-400">المنصة النشطة:</span>
                  <span className="text-white font-bold">{exchangeLabel} Futures</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">مصدر البيانات:</span>
                  <span className="text-cyan-300 font-mono">{data.source}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">محرك Railway:</span>
                  <span className={data.engineOnline ? 'text-emerald-400' : 'text-amber-300'}>
                    {data.engineOnline ? 'يعمل بالخلفية' : 'وضع فحص Vercel'}
                  </span>
                </div>
                {data.engineAuthError && (
                  <div className="rounded-lg bg-amber-500/15 border border-amber-400/40 px-2.5 py-2 text-[11px] text-amber-200 leading-relaxed">
                    {data.engineAuthMessage ??
                      'تعذر مصادقة Vercel مع محرك Railway: تأكد من تطابق ENGINE_API_KEY بين Vercel وRailway.'}
                  </div>
                )}
                <div className="flex justify-between">
                  <span className="text-slate-400">حساب {exchangeLabel}:</span>
                  <span className={data.account.connected ? 'text-emerald-400' : 'text-rose-300'}>
                    {data.account.connected ? 'متصل ومصادق' : 'غير مربوط'}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">الرصيد المتاح:</span>
                  <span dir="ltr" className="font-mono text-white">
                    {data.account.availableBalance.toFixed(2)} USDT
                  </span>
                </div>
                {data.engineHeartbeat && (
                  <>
                    <div className="flex justify-between">
                      <span className="text-slate-400">تزامن الوقت (Offset):</span>
                      <span dir="ltr" className="font-mono text-slate-200">
                        {data.engineHeartbeat.server_time_offset_ms} ms
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-400">نموذج ML النشط:</span>
                      <span dir="ltr" className="font-mono text-emerald-300 truncate max-w-[140px]">
                        {data.engineHeartbeat.active_model_version ?? 'untrained'}
                      </span>
                    </div>
                  </>
                )}
              </div>

              {data.readiness && (
                <div className="space-y-1.5 pt-2 border-t border-slate-800">
                  <div className="flex items-center justify-between text-[11px] font-semibold">
                    <span className="text-slate-400">فحوصات الجاهزية ({exchangeLabel}):</span>
                    <span className={data.readiness.isReadyToTrade ? 'text-emerald-400' : 'text-amber-300'}>
                      {data.readiness.isReadyToTrade ? 'مكتمل' : 'غير مكتمل'}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-1 text-[10px]">
                    {(
                      [
                        ['REST', data.readiness.checks.binanceRestReady],
                        ['الماسح', data.readiness.checks.universeReady],
                        ['الشموع', data.readiness.checks.candlesReady],
                        ['الدفتر L2', data.readiness.checks.orderbookReady],
                        ['Market WS', data.readiness.checks.marketWsReady],
                        ['الحساب', data.readiness.checks.accountReady],
                        ['User Stream', data.readiness.checks.userStreamReady],
                        ['المطابقة', data.readiness.checks.positionsReconciled],
                        ['نموذج ML', data.readiness.checks.mlModelReady],
                      ] as const
                    ).map(([label, ok]) => (
                      <div
                        key={label}
                        className={`flex items-center justify-between rounded px-2 py-1 ${
                          ok ? 'bg-emerald-500/10 text-emerald-300' : 'bg-slate-900 text-slate-400'
                        }`}
                      >
                        <span>{label}</span>
                        <span>{ok ? '✓' : '✕'}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <button
                type="button"
                onClick={() => {
                  void fetchDashboard(selectedExchange);
                  setDrawerOpen(false);
                }}
                className="w-full flex items-center justify-center gap-2 rounded-xl bg-slate-800 py-2.5 text-xs font-semibold text-white hover:bg-slate-700 min-h-[44px]"
              >
                <RefreshCw className="w-4 h-4" />
                <span>تحديث البيانات الآن</span>
              </button>

              {!isInstalled && isInstallable && (
                <button
                  type="button"
                  onClick={() => void install()}
                  className="w-full flex items-center justify-center gap-2 rounded-xl bg-emerald-500/20 border border-emerald-400/40 py-2.5 text-xs font-bold text-emerald-200 min-h-[44px]"
                >
                  <Download className="w-4 h-4" />
                  <span>تثبيت التطبيق (PWA)</span>
                </button>
              )}
            </div>

            <div className="space-y-2">
              <button
                type="button"
                onClick={() => {
                  setDrawerOpen(false);
                  setActiveTab('settings');
                }}
                className="w-full rounded-xl border border-slate-700 py-2.5 text-xs text-slate-300 hover:bg-slate-800 min-h-[44px]"
              >
                إدارة المفاتيح والإعدادات
              </button>
              {authEnforced && (
                <button
                  type="button"
                  onClick={() => void handleLogoutSession()}
                  className="w-full flex items-center justify-center gap-2 rounded-xl border border-rose-500/35 bg-rose-950/30 py-2.5 text-xs text-rose-200 hover:bg-rose-950/50 min-h-[44px]"
                >
                  <LogOut className="w-4 h-4" />
                  <span>قفل الجلسة</span>
                </button>
              )}
            </div>
          </div>
          <div className="flex-1" onClick={() => setDrawerOpen(false)} />
        </div>
      )}

      {/* =================================================================
          LIVE TRADING CONFIRMATION MODAL
         ================================================================= */}
      {showStartConfirm && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-sm glass-card rounded-2xl p-5 space-y-4">
            <div className="flex items-center gap-2 text-amber-300">
              <ShieldAlert className="w-5 h-5" />
              <h3 className="font-bold text-base">تأكيد تفعيل التداول الحقيقي ({exchangeLabel})</h3>
            </div>
            <p className="text-xs text-slate-300 leading-relaxed">
              سيقوم محرك {exchangeLabel} بإرسال أوامر فعلية على حسابك الحقيقي عند تطابق شروط السيولة واحتمال ML ({(data.settings.minMlProbability * 100).toFixed(0)}%) ومخاطرة ({data.settings.maxRiskPerTradePct}%). ستستمر المنصة الأخرى بالعمل بالخلفية بشكل مستقل.
            </p>
            {data.readiness && !data.readiness.isReadyToTrade && (
              <div className="rounded-xl bg-amber-500/15 border border-amber-400/40 p-2.5 text-[11px] text-amber-200 space-y-1">
                <div className="font-bold">فحوصات الجاهزية غير مكتملة:</div>
                {data.readiness.blockingReasons.slice(0, 3).map((reason, idx) => (
                  <div key={idx}>• {reason}</div>
                ))}
              </div>
            )}
            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => setShowStartConfirm(false)}
                className="rounded-xl bg-slate-800 py-2.5 text-xs font-semibold text-slate-200 min-h-[44px]"
              >
                إلغاء
              </button>
              <button
                type="button"
                disabled={controlBusy}
                onClick={() => void handleEngineControl('START_TRADING')}
                className={`rounded-xl font-bold py-2.5 text-xs min-h-[44px] ${
                  isMexc ? 'bg-[#1972ff] text-white' : 'bg-emerald-500 text-slate-950'
                }`}
              >
                {controlBusy ? 'جاري التحقق...' : 'تأكيد التشغيل'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* =================================================================
          OPPORTUNITY LIQUIDITY & ORDERFLOW DETAIL MODAL
         ================================================================= */}
      {showOpportunityModal && data.bestOpportunity && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4">
          <div className="w-full max-w-md glass-card rounded-t-3xl sm:rounded-2xl p-5 space-y-3">
            <div className="flex items-center justify-between border-b border-slate-800 pb-2">
              <span dir="ltr" className="font-bold text-white text-base">
                {data.bestOpportunity.symbol} — {data.bestOpportunity.direction} ({exchangeLabel})
              </span>
              <button
                type="button"
                onClick={() => setShowOpportunityModal(false)}
                className="p-2 text-slate-400 hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2 text-xs">
              <div className="rounded-xl bg-slate-900/70 p-2.5">
                <div className="text-slate-400">نظام السوق</div>
                <div className="font-semibold text-cyan-300 mt-0.5">
                  {data.bestOpportunity.marketRegime}
                </div>
              </div>
              <div className="rounded-xl bg-slate-900/70 p-2.5">
                <div className="text-slate-400">احتمال ML المعاير</div>
                <div className="font-semibold text-emerald-300 mt-0.5 tabular-nums">
                  {data.bestOpportunity.calibratedProbability !== null
                    ? `${(data.bestOpportunity.calibratedProbability * 100).toFixed(1)}%`
                    : 'غير مدرّب (بانتظار التدريب)'}
                </div>
              </div>
              <div className="rounded-xl bg-slate-900/70 p-2.5">
                <div className="text-slate-400">Daily UTC VWAP</div>
                <div dir="ltr" className="font-mono text-white mt-0.5">
                  {data.bestOpportunity.vwap.toFixed(6)}
                </div>
              </div>
              <div className="rounded-xl bg-slate-900/70 p-2.5">
                <div className="text-slate-400">اختلال دفتر الأوامر L5</div>
                <div dir="ltr" className="font-mono text-white mt-0.5">
                  {(data.bestOpportunity.orderbookImbalanceL5 * 100).toFixed(1)}%
                </div>
              </div>
            </div>

            <div className="space-y-1 text-xs">
              <div className="text-slate-400 font-semibold">التحليل الهيكلي:</div>
              {data.bestOpportunity.rationale.map((line, i) => (
                <div key={i} className="text-slate-200 bg-slate-900/50 rounded-lg px-2.5 py-1.5">
                  {line}
                </div>
              ))}
            </div>

            {data.topCandidates && data.topCandidates.length > 0 && (
              <div className="space-y-1.5 text-xs pt-1 border-t border-slate-800/80">
                <div className="text-slate-400 font-semibold">ترتيب ماسح {exchangeLabel} الآن:</div>
                <div className="max-h-40 overflow-y-auto space-y-1">
                  {data.topCandidates.map((cand, idx) => (
                    <div
                      key={cand.symbol}
                      className="flex items-center justify-between bg-slate-900/50 rounded-lg px-2.5 py-1.5 tabular-nums"
                    >
                      <span dir="ltr" className="font-semibold text-white">
                        #{idx + 1} {cand.symbol}
                      </span>
                      <span
                        dir="ltr"
                        className={cand.priceChangePct24h >= 0 ? 'text-emerald-400' : 'text-rose-400'}
                      >
                        {cand.priceChangePct24h >= 0 ? '+' : ''}
                        {cand.priceChangePct24h.toFixed(2)}%
                      </span>
                      <span dir="ltr" className="text-cyan-300 font-mono">
                        {cand.scannerScore.toFixed(1)} · {cand.spreadBps.toFixed(1)}bps
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* =================================================================
          OPEN POSITIONS MODAL
         ================================================================= */}
      {showPositionsModal && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4">
          <div className="w-full max-w-md glass-card-cyan rounded-t-3xl sm:rounded-2xl p-5 space-y-3">
            <div className="flex items-center justify-between border-b border-slate-800 pb-2">
              <span className="font-bold text-white">
                الصفقات الحية المفتوحة ({exchangeLabel} · {data.openPositions.length})
              </span>
              <button
                type="button"
                onClick={() => setShowPositionsModal(false)}
                className="p-2 text-slate-400 hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {data.openPositions.length === 0 ? (
              <p className="text-xs text-slate-400 py-4 text-center">
                لا توجد صفقات حية مفتوحة حالياً على {exchangeLabel} Futures.
              </p>
            ) : (
              <div className="space-y-2.5 max-h-[60vh] overflow-y-auto">
                {data.openPositions.map((p) => {
                  const intel =
                    p.lastIntelEval ??
                    data.positionIntelligence?.find((item) => item.symbol === p.symbol);
                  return (
                    <div
                      key={p.symbol}
                      className="rounded-xl bg-slate-900/80 border border-slate-800 p-3 text-xs space-y-2"
                    >
                      <div className="flex justify-between font-bold">
                        <span dir="ltr">
                          {p.symbol} ({p.direction} {p.leverage}x)
                        </span>
                        <span
                          dir="ltr"
                          className={p.unrealizedPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}
                        >
                          {p.unrealizedPnl >= 0 ? '+' : ''}
                          {p.unrealizedPnl.toFixed(4)} USDT
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400 tabular-nums">
                        الدخول: {p.entryPrice} · المارك: {p.markPrice} · التصفية: {p.liquidationPrice}
                      </div>
                      {intel && (
                        <div className="rounded-lg bg-slate-950/70 border border-slate-800/80 p-2 text-[11px] space-y-1">
                          <div className="flex justify-between">
                            <span className="text-slate-400">صافي العائم / الذروة:</span>
                            <span dir="ltr" className="font-mono text-cyan-300">
                              {intel.netUnrealizedPnl.toFixed(3)} / {intel.peakNetPnl.toFixed(3)} USDT
                            </span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-slate-400">خطر الانعكاس / القرار:</span>
                            <span dir="ltr" className="font-mono text-amber-300">
                              {intel.riskLevel} ({(intel.reversalProbability * 100).toFixed(0)}%) · {intel.action}
                            </span>
                          </div>
                        </div>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleClosePosition(p.symbol)}
                        className="w-full rounded-lg bg-rose-500/20 border border-rose-500/40 py-2 text-rose-200 font-semibold"
                      >
                        إغلاق الصفقة فوراً
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
