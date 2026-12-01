'use client';

import React from 'react';
import { motion } from 'motion/react';
import {
  ArrowDown,
  ArrowUp,
  BarChart3,
  CheckCircle2,
  ChevronLeft,
  Clock,
  Coins,
  Crosshair,
  List,
  Rocket,
  ShieldCheck,
  TrendingUp,
  Trophy,
  Wallet,
  XCircle,
  Zap,
} from 'lucide-react';
import { SparklineSvg } from './SparklineSvg';
import type { DashboardData } from './types';

interface DashboardHomeProps {
  data: DashboardData;
  loading: boolean;
  onOpenPositions: () => void;
  onOpenStats: () => void;
  onInspectOpportunity: () => void;
  onOpenSettings: () => void;
}

const EQUALIZER_WEIGHTS = [0.35, 0.55, 0.72, 0.9, 0.62, 1.0, 0.78, 0.95, 0.65, 0.48, 0.34];

function formatRelativeArabicTime(isoDate: string): string {
  const diffSec = Math.max(1, Math.floor((Date.now() - new Date(isoDate).getTime()) / 1000));
  if (diffSec < 60) return `منذ ${diffSec} ثانية`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `منذ ${diffMin} دقائق`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `منذ ${diffHr} ساعة`;
  return `منذ ${Math.floor(diffHr / 24)} يوم`;
}

export function DashboardHome({
  data,
  loading,
  onOpenPositions,
  onOpenStats,
  onInspectOpportunity,
  onOpenSettings,
}: DashboardHomeProps) {
  const { account, settings, openPositions, bestOpportunity, tradeHistory } = data;
  const isAccountConnected = account.connected;
  const isReady = data.engineState === 'READY' || Boolean(data.readiness?.isReadyToTrade);
  const isTradingActive = settings.tradingEnabled && !settings.emergencyStop && data.engineState === 'TRADING';
  const isScanning =
    data.engineState === 'SCANNING' || isReady || isTradingActive || data.binancePublicConnected || data.engineOnline;

  const netPnl = isAccountConnected
    ? account.sessionRealizedPnl + account.totalUnrealizedProfit
    : account.cumulativeRealizedPnl;

  const balancePct =
    isAccountConnected && account.totalWalletBalance > 0
      ? (netPnl / account.totalWalletBalance) * 100
      : 0;

  // Build real equity sparkline from tradeHistory (never fabricated)
  const equitySeries = React.useMemo(() => {
    if (!tradeHistory || tradeHistory.length === 0) return [];
    return [...tradeHistory]
      .reverse()
      .slice(-15)
      .reduce<number[]>((acc, t) => {
        const prev = acc.length > 0 ? acc[acc.length - 1] : 0;
        acc.push(prev + Number(t.net_pnl ?? 0));
        return acc;
      }, []);
  }, [tradeHistory]);

  // Real calculated risk position notional based on real availableBalance & risk %
  const estimatedPositionNotional = React.useMemo(() => {
    if (!isAccountConnected || account.availableBalance <= 0) return null;
    const riskBudget = account.availableBalance * (settings.maxRiskPerTradePct / 100);
    // Standard 0.4% stop distance preview capped by maxLeveragePolicy * availableBalance
    const notional = Math.min(
      riskBudget / 0.0045,
      account.availableBalance * settings.maxLeveragePolicy * 0.85
    );
    return notional;
  }, [isAccountConnected, account.availableBalance, settings.maxRiskPerTradePct, settings.maxLeveragePolicy]);

  const lastTrade = tradeHistory[0] ?? null;

  const engineHeadline = settings.emergencyStop
    ? 'إيقاف طارئ'
    : !isAccountConnected
      ? 'بانتظار الربط'
      : isTradingActive
        ? 'يعمل الآن'
        : isReady
          ? 'جاهز للتداول'
          : 'فحص السوق';

  const engineSubline = settings.emergencyStop
    ? 'تم إيقاف التنفيذ لحماية الحساب'
    : !isAccountConnected
      ? 'فحص السوق مستمر — اربط مفاتيح Binance'
      : isTradingActive
        ? 'مراقبة السيولة وإدارة الصفقات...'
        : isReady
          ? 'البيانات والحساب والـ ML جاهزة للتداول'
          : data.readiness?.blockingReasons?.[0] ?? 'فحص السوق وتجهيز الشروط...';

  const oppSymbolDisplay = bestOpportunity
    ? bestOpportunity.symbol.replace('USDT', '/USDT')
    : loading
      ? 'جاري الفحص...'
      : '---/USDT';

  const oppTickerShort = bestOpportunity
    ? bestOpportunity.symbol.replace('1000', '').replace('USDT', '')
    : 'NQS';

  return (
    <div className="space-y-3.5 pb-4">
      {/* =====================================================================
          HERO 3-PART CLUSTER: Account Balance | Center Engine Gauge | Net PnL
          (Matches reference screenshot left-center-right layout on mobile & desktop)
         ===================================================================== */}
      <div className="grid grid-cols-12 items-center gap-2.5 sm:gap-4 pt-1">
        {/* Right-in-RTL / Visual Right or Left: Account Balance Card */}
        <div className="col-span-4 glass-card rounded-2xl p-2.5 sm:p-4 flex flex-col justify-between min-h-[146px] sm:min-h-[168px]">
          <div className="flex flex-col items-center text-center gap-1">
            <div className="w-8 h-8 rounded-xl bg-emerald-500/15 border border-emerald-400/25 flex items-center justify-center text-emerald-400">
              <Wallet className="w-4 h-4" />
            </div>
            <span className="text-[11px] sm:text-xs text-slate-300 font-medium">رصيد الحساب</span>
          </div>

          <div className="text-center my-1">
            <div className="text-xl sm:text-3xl font-bold tracking-tight text-white tabular-nums font-[family-name:var(--font-mono)]">
              {isAccountConnected ? account.totalWalletBalance.toFixed(2) : '--.--'}
            </div>
            <div className="text-[11px] text-slate-400 font-semibold tracking-wider">USDT</div>
          </div>

          {isAccountConnected ? (
            <div className="flex items-center justify-center gap-1 text-[10px] sm:text-xs font-medium tabular-nums text-emerald-400">
              <TrendingUp className="w-3 h-3 shrink-0" />
              <span dir="ltr">
                {netPnl >= 0 ? '+' : ''}
                {netPnl.toFixed(2)} ({balancePct >= 0 ? '+' : ''}
                {balancePct.toFixed(2)}%)
              </span>
            </div>
          ) : (
            <button
              type="button"
              onClick={onOpenSettings}
              className="text-[10px] sm:text-xs text-cyan-400 hover:text-cyan-300 underline underline-offset-2 text-center"
            >
              ربط الحساب
            </button>
          )}
        </div>

        {/* Center Circular Engine Gauge */}
        <div className="col-span-4 flex items-center justify-center">
          <div className="relative w-[132px] h-[132px] sm:w-[172px] sm:h-[172px] rounded-full hero-gauge-ring flex flex-col items-center justify-center p-2.5 border-2 border-emerald-400/50">
            {/* Rotating outer emerald/cyan arc */}
            <svg
              viewBox="0 0 120 120"
              className={`absolute inset-0 w-full h-full -rotate-90 ${isScanning ? 'opacity-100' : 'opacity-40'}`}
            >
              <defs>
                <linearGradient id="gaugeArc" x1="0%" y1="0%" x2="100%" y2="100%">
                  <stop offset="0%" stopColor="#10b981" />
                  <stop offset="60%" stopColor="#22d3ee" />
                  <stop offset="100%" stopColor="#10b981" stopOpacity="0.15" />
                </linearGradient>
              </defs>
              <circle
                cx="60"
                cy="60"
                r="57"
                fill="none"
                stroke="url(#gaugeArc)"
                strokeWidth="3.5"
                strokeDasharray="270 90"
                strokeLinecap="round"
              />
            </svg>

            <div className="relative z-10 flex flex-col items-center text-center">
              <Rocket
                className={`w-5 h-5 sm:w-6 sm:h-6 mb-1 ${
                  isTradingActive ? 'text-emerald-400' : 'text-cyan-300'
                }`}
              />
              <div className="text-xs sm:text-base font-bold text-white leading-tight">
                {engineHeadline}
              </div>
              <div className="text-[9px] sm:text-[11px] text-slate-300/85 mt-0.5 leading-tight max-w-[104px] sm:max-w-[130px] line-clamp-2">
                {engineSubline}
              </div>

              {/* Signal Equalizer Bars inside bottom of circle */}
              <div className="flex items-end justify-center gap-[2.5px] sm:gap-1 h-4 sm:h-5 mt-2">
                {EQUALIZER_WEIGHTS.map((w, idx) => (
                  <motion.span
                    key={idx}
                    className="w-[2.5px] sm:w-[3px] rounded-full bg-gradient-to-t from-emerald-500 to-cyan-300"
                    animate={
                      isScanning
                        ? {
                            height: [`${Math.round(w * 8)}px`, `${Math.round(w * 16)}px`, `${Math.round(w * 9)}px`],
                          }
                        : { height: `${Math.round(w * 8)}px` }
                    }
                    transition={
                      isScanning
                        ? {
                            repeat: Infinity,
                            duration: 1.1 + idx * 0.08,
                            ease: 'easeInOut',
                          }
                        : undefined
                    }
                  />
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* Net PnL Card */}
        <div className="col-span-4 glass-card-cyan rounded-2xl p-2.5 sm:p-4 flex flex-col justify-between min-h-[146px] sm:min-h-[168px]">
          <div className="flex flex-col items-center text-center gap-1">
            <div className="w-8 h-8 rounded-xl bg-cyan-500/15 border border-cyan-400/25 flex items-center justify-center text-cyan-400">
              <TrendingUp className="w-4 h-4" />
            </div>
            <span className="text-[11px] sm:text-xs text-slate-300 font-medium">صافي الأرباح</span>
          </div>

          <div className="text-center my-1">
            <div
              dir="ltr"
              className={`text-xl sm:text-3xl font-bold tracking-tight tabular-nums font-[family-name:var(--font-mono)] ${
                netPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
              }`}
            >
              {isAccountConnected || tradeHistory.length > 0
                ? `${netPnl >= 0 ? '+' : ''}${netPnl.toFixed(2)}`
                : '0.00'}
            </div>
            <div className="text-[11px] text-slate-400 font-semibold tracking-wider">USDT</div>
          </div>

          <div className="-mx-1 -mb-1">
            <SparklineSvg values={equitySeries} positive={netPnl >= 0} height={28} />
          </div>
        </div>
      </div>

      {/* =====================================================================
          BEST CURRENT OPPORTUNITY CARD (أفضل فرصة حالية)
         ===================================================================== */}
      <div
        role="button"
        tabIndex={0}
        onClick={onInspectOpportunity}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') onInspectOpportunity();
        }}
        className="glass-card rounded-2xl p-3.5 sm:p-4 cursor-pointer transition-transform active:scale-[0.99] hover:border-emerald-400/40"
      >
        <div className="flex items-center justify-between gap-2 mb-3">
          <div className="flex items-center gap-2">
            <Crosshair className="w-5 h-5 text-emerald-400 shrink-0" />
            <h2 className="text-sm sm:text-base font-bold text-white">أفضل فرصة حالية</h2>
          </div>

          <div
            className={`flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold border ${
              bestOpportunity?.hasActiveSignal
                ? 'bg-emerald-500/20 border-emerald-400/50 text-emerald-300'
                : 'bg-cyan-500/15 border-cyan-400/35 text-cyan-200'
            }`}
          >
            <Zap className="w-3.5 h-3.5" />
            <span>
              {bestOpportunity?.hasActiveSignal
                ? 'فرصة قوية'
                : bestOpportunity
                  ? 'مراقبة السيولة'
                  : 'جاري المسح'}
            </span>
          </div>
        </div>

        <div className="flex items-center justify-between gap-3">
          {/* Token Avatar + Symbol + 24h Change & Real Sparkline */}
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <div className="relative w-14 h-14 sm:w-16 sm:h-16 rounded-full bg-gradient-to-br from-emerald-500/25 via-slate-900 to-cyan-500/25 border-2 border-emerald-400/60 shadow-[0_0_18px_rgba(16,185,129,0.25)] flex items-center justify-center shrink-0">
              <span className="text-sm sm:text-base font-extrabold text-emerald-300 font-[family-name:var(--font-jakarta)] tracking-tight">
                {oppTickerShort.slice(0, 5)}
              </span>
            </div>

            <div className="min-w-0 flex-1">
              <div
                dir="ltr"
                className="text-base sm:text-lg font-bold text-white font-[family-name:var(--font-jakarta)] truncate text-right"
              >
                {oppSymbolDisplay}
              </div>

              {bestOpportunity ? (
                <div className="flex items-center gap-2 mt-0.5">
                  <span
                    dir="ltr"
                    className={`text-xs sm:text-sm font-bold tabular-nums font-[family-name:var(--font-mono)] ${
                      bestOpportunity.priceChangePct24h >= 0 ? 'text-emerald-400' : 'text-rose-400'
                    }`}
                  >
                    {bestOpportunity.priceChangePct24h >= 0 ? '▲ +' : '▼ '}
                    {bestOpportunity.priceChangePct24h.toFixed(2)}%
                  </span>
                  <div className="w-16 sm:w-24">
                    <SparklineSvg
                      values={bestOpportunity.sparkline}
                      positive={bestOpportunity.priceChangePct24h >= 0}
                      height={24}
                    />
                  </div>
                </div>
              ) : (
                <p className="text-xs text-slate-400 mt-0.5">بانتظار بيانات السوق الحية من Binance</p>
              )}
            </div>
          </div>

          {/* Vertical Divider + Direction CTA */}
          <div className="border-r border-slate-700/70 pr-3 flex flex-col items-center gap-1.5 shrink-0">
            <div className="flex items-center gap-1 text-[11px] sm:text-xs text-slate-300">
              <span>اتجاه الصفقة</span>
              {bestOpportunity?.direction === 'SHORT' ? (
                <ArrowDown className="w-3.5 h-3.5 text-rose-400" />
              ) : (
                <ArrowUp className="w-3.5 h-3.5 text-emerald-400" />
              )}
            </div>
            <div
              className={`min-w-[84px] sm:min-w-[100px] h-9 rounded-lg flex items-center justify-center font-bold text-sm tracking-wider font-[family-name:var(--font-jakarta)] border ${
                bestOpportunity?.direction === 'SHORT'
                  ? 'bg-rose-500/20 border-rose-400/60 text-rose-300 shadow-[0_0_16px_rgba(244,63,94,0.2)]'
                  : 'bg-emerald-500/20 border-emerald-400/60 text-emerald-300 shadow-[0_0_16px_rgba(16,185,129,0.25)]'
              }`}
            >
              {bestOpportunity?.direction ?? 'SCAN'}
            </div>
          </div>
        </div>
      </div>

      {/* =====================================================================
          3-COLUMN TRADE PARAMETERS BAR
         ===================================================================== */}
      <div className="glass-card rounded-2xl px-3 py-3 grid grid-cols-3 divide-x divide-x-reverse divide-slate-700/60 text-center">
        <div className="px-1">
          <div className="flex items-center justify-center gap-1 text-[11px] sm:text-xs text-slate-300">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            <span>الرافعة المالية</span>
          </div>
          <div
            dir="ltr"
            className="text-base sm:text-lg font-bold text-white mt-1 tabular-nums font-[family-name:var(--font-mono)]"
          >
            {settings.maxLeveragePolicy}x
          </div>
        </div>

        <div className="px-1">
          <div className="flex items-center justify-center gap-1 text-[11px] sm:text-xs text-slate-300">
            <Coins className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            <span>حجم المركز</span>
          </div>
          <div
            dir="ltr"
            className="text-base sm:text-lg font-bold text-white mt-1 tabular-nums font-[family-name:var(--font-mono)]"
          >
            {estimatedPositionNotional !== null
              ? `${estimatedPositionNotional.toFixed(2)} USDT`
              : '-- USDT'}
          </div>
        </div>

        <div className="px-1">
          <div className="flex items-center justify-center gap-1 text-[11px] sm:text-xs text-slate-300">
            <BarChart3 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            <span>مستوى المخاطرة</span>
          </div>
          <div
            dir="ltr"
            className="text-base sm:text-lg font-bold text-white mt-1 tabular-nums font-[family-name:var(--font-mono)]"
          >
            {settings.maxRiskPerTradePct.toFixed(1)}%
          </div>
        </div>
      </div>

      {/* =====================================================================
          2-COLUMN SUMMARY CARDS: Open Positions & Total Realized Profits
         ===================================================================== */}
      <div className="grid grid-cols-2 gap-3">
        <button
          type="button"
          onClick={onOpenPositions}
          className="glass-card-cyan rounded-2xl p-3.5 text-right transition-transform active:scale-[0.98] hover:border-cyan-400/50"
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5 text-xs sm:text-sm text-slate-200 font-medium">
              <Clock className="w-4 h-4 text-cyan-400 shrink-0" />
              <span>الصفقات المفتوحة</span>
            </div>
            <ChevronLeft className="w-4 h-4 text-slate-400" />
          </div>
          <div className="text-2xl sm:text-3xl font-bold text-white text-center my-2 tabular-nums font-[family-name:var(--font-mono)]">
            {openPositions.length}
          </div>
          <div className="h-1 w-full rounded-full bg-slate-800 overflow-hidden">
            <div
              className="h-full bg-gradient-to-r from-cyan-500 to-emerald-400 rounded-full transition-all"
              style={{
                width: `${Math.min(
                  100,
                  (openPositions.length / Math.max(1, settings.maxOpenPositions)) * 100
                )}%`,
              }}
            />
          </div>
        </button>

        <button
          type="button"
          onClick={onOpenStats}
          className="glass-card rounded-2xl p-3.5 text-right transition-transform active:scale-[0.98] hover:border-emerald-400/50"
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5 text-xs sm:text-sm text-slate-200 font-medium">
              <Trophy className="w-4 h-4 text-amber-400 shrink-0" />
              <span>إجمالي الأرباح</span>
            </div>
            <ChevronLeft className="w-4 h-4 text-slate-400" />
          </div>
          <div
            dir="ltr"
            className={`text-lg sm:text-2xl font-bold text-center my-2.5 tabular-nums font-[family-name:var(--font-mono)] ${
              account.cumulativeRealizedPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
            }`}
          >
            {account.cumulativeRealizedPnl >= 0 ? '+' : ''}
            {account.cumulativeRealizedPnl.toFixed(2)} USDT
          </div>
          <div className="h-1 w-full rounded-full bg-slate-800 overflow-hidden">
            <div
              className={`h-full rounded-full ${
                account.cumulativeRealizedPnl >= 0 ? 'bg-emerald-400' : 'bg-rose-500'
              }`}
              style={{ width: account.cumulativeRealizedPnl !== 0 ? '70%' : '12%' }}
            />
          </div>
        </button>
      </div>

      {/* =====================================================================
          LAST TRADE CARD (آخر صفقة)
         ===================================================================== */}
      <div className="glass-card rounded-2xl p-3.5 sm:p-4">
        <div className="flex items-center justify-between mb-2.5">
          <div className="flex items-center gap-1.5 text-xs sm:text-sm font-semibold text-slate-200">
            <List className="w-4 h-4 text-emerald-400" />
            <span>آخر صفقة</span>
          </div>
        </div>

        {lastTrade ? (
          <div className="flex items-center justify-between gap-2 text-xs sm:text-sm">
            <div
              className={`flex items-center gap-1.5 rounded-full px-3 py-1 font-semibold border ${
                lastTrade.outcome === 'WIN'
                  ? 'bg-emerald-500/20 border-emerald-400/40 text-emerald-300'
                  : 'bg-rose-500/20 border-rose-400/40 text-rose-300'
              }`}
            >
              {lastTrade.outcome === 'WIN' ? (
                <CheckCircle2 className="w-3.5 h-3.5" />
              ) : (
                <XCircle className="w-3.5 h-3.5" />
              )}
              <span>{lastTrade.outcome === 'WIN' ? 'نجاح' : 'خسارة'}</span>
            </div>

            <div
              dir="ltr"
              className={`font-bold tabular-nums font-[family-name:var(--font-mono)] ${
                Number(lastTrade.net_pnl) >= 0 ? 'text-emerald-400' : 'text-rose-400'
              }`}
            >
              {Number(lastTrade.net_pnl) >= 0 ? '+' : ''}
              {Number(lastTrade.net_pnl).toFixed(2)} USDT
            </div>

            <div className="text-center">
              <div dir="ltr" className="font-semibold text-white font-[family-name:var(--font-jakarta)]">
                {lastTrade.symbol.replace('USDT', '/USDT')}
              </div>
              <div className="text-[11px] text-slate-400 tabular-nums">{lastTrade.leverage}x</div>
            </div>

            <div className="flex items-center gap-1 text-[11px] text-slate-400">
              <Clock className="w-3 h-3" />
              <span>{formatRelativeArabicTime(lastTrade.closed_at)}</span>
            </div>
          </div>
        ) : (
          <div className="text-center py-2 text-xs text-slate-400">
            لا توجد صفقات مغلقة مسجلة بعد — ستظهر هنا النتائج الفعلية من Binance فور إغلاق أول صفقة.
          </div>
        )}
      </div>
    </div>
  );
}
