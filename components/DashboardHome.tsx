'use client';

import React from 'react';
import { motion } from 'motion/react';
import {
  ArrowDown,
  ArrowUp,
  BarChart3,
  Bot,
  Brain,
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
import type { DashboardData, ExchangeId } from './types';

interface DashboardHomeProps {
  exchangeId: ExchangeId;
  data: DashboardData;
  loading: boolean;
  onOpenPositions: () => void;
  onOpenStats: () => void;
  onInspectOpportunity: () => void;
  onOpenSettings: () => void;
  onOpenHistory: () => void;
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

function formatSymbolDisplay(symbol: string): string {
  if (symbol.includes('_')) return symbol.replace('_', '/');
  return symbol.replace('USDT', '/USDT');
}

export function DashboardHome({
  exchangeId,
  data,
  loading,
  onOpenPositions,
  onOpenStats,
  onInspectOpportunity,
  onOpenSettings,
  onOpenHistory,
}: DashboardHomeProps) {
  const { account, settings, openPositions, bestOpportunity, tradeHistory, paperTrading, mlStatus, capabilities } =
    data;
  const isMexc = exchangeId === 'mexc';
  const exchangeLabel = isMexc ? 'MEXC' : 'Binance';

  const isAccountConnected = account.connected;
  const isReady = data.engineState === 'READY' || Boolean(data.readiness?.isReadyToTrade);
  const isTradingActive = settings.tradingEnabled && !settings.emergencyStop && data.engineState === 'TRADING';
  const isScanning =
    data.engineState === 'SCANNING' ||
    isReady ||
    isTradingActive ||
    data.binancePublicConnected ||
    data.exchangePublicConnected ||
    data.engineOnline;

  const netPnl = isAccountConnected
    ? account.sessionRealizedPnl + account.totalUnrealizedProfit
    : account.cumulativeRealizedPnl;

  const balancePct =
    isAccountConnected && account.totalWalletBalance > 0
      ? (netPnl / account.totalWalletBalance) * 100
      : 0;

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

  const estimatedPositionNotional = React.useMemo(() => {
    if (!isAccountConnected || account.availableBalance <= 0) return null;
    const riskBudget = account.availableBalance * (settings.maxRiskPerTradePct / 100);
    return Math.min(riskBudget / 0.0045, account.availableBalance * settings.maxLeveragePolicy * 0.85);
  }, [isAccountConnected, account.availableBalance, settings.maxRiskPerTradePct, settings.maxLeveragePolicy]);

  const lastTrade = tradeHistory[0] ?? null;

  const engineHeadline = settings.emergencyStop
    ? 'إيقاف طارئ'
    : !isAccountConnected
      ? 'تداول ورقي ذاتي'
      : isTradingActive
        ? 'يتداول الآن'
        : isReady
          ? 'جاهز للتداول'
          : 'فحص السوق';

  const engineSubline = settings.emergencyStop
    ? 'تم إيقاف التنفيذ لحماية الحساب'
    : !isAccountConnected
      ? `الماسح والـ Paper وML يعملون على ${exchangeLabel}`
      : isTradingActive
        ? `مراقبة السيولة وإدارة الصفقات على ${exchangeLabel}...`
        : isReady
          ? 'البيانات والحساب والـ ML جاهزة للتداول'
          : data.readiness?.blockingReasons?.[0] ?? `فحص سيولة ${exchangeLabel}...`;

  const oppSymbolDisplay = bestOpportunity
    ? formatSymbolDisplay(bestOpportunity.symbol)
    : loading
      ? 'جاري الفحص...'
      : '---/USDT';

  const oppTickerShort = bestOpportunity
    ? bestOpportunity.symbol.replace('1000', '').replace(/_?USDT$/, '')
    : isMexc
      ? 'MEXC'
      : 'NQS';

  const primaryBorderClass = isMexc ? 'border-[#1972ff]/50' : 'border-emerald-400/50';
  const primaryTextClass = isMexc ? 'text-sky-400' : 'text-emerald-400';
  const primaryIconBgClass = isMexc
    ? 'bg-[#1972ff]/15 border-[#1972ff]/35 text-sky-400'
    : 'bg-emerald-500/15 border-emerald-400/25 text-emerald-400';
  const barGradientClass = isMexc ? 'from-[#1972ff] to-cyan-300' : 'from-emerald-500 to-cyan-300';

  const paperAcct = paperTrading?.account;
  const paperWinRate =
    paperAcct && paperAcct.tradesCount > 0 ? (paperAcct.winsCount / paperAcct.tradesCount) * 100 : 0;

  return (
    <div className="space-y-3.5 pb-4">
      {/* Execution Capability Notice when MEXC OpenAPI order API is restricted/maintenance */}
      {isMexc && capabilities && !capabilities.executionSupported && isAccountConnected && (
        <div className="rounded-xl bg-[#0c1d3d]/90 border border-sky-400/35 px-3.5 py-2.5 text-xs text-sky-100 flex items-center justify-between gap-3">
          <div>
            <span className="font-bold text-sky-300">تنبيه قدرات MEXC OpenAPI: </span>
            <span>
              التداول الحقيقي مقيد حالياً على OpenAPI، بينما يستمر الماسح والتداول الورقي الذاتي وتدريب ML بشكل كامل.
            </span>
          </div>
          <span dir="ltr" className="text-[11px] font-mono text-amber-300 whitespace-nowrap shrink-0">
            PAPER + ML ACTIVE
          </span>
        </div>
      )}

      {/* =====================================================================
          HERO 3-PART CLUSTER: Account Balance | Center Engine Gauge | Net PnL
         ===================================================================== */}
      <div className="grid grid-cols-12 items-center gap-2.5 sm:gap-4 pt-1">
        <div className="col-span-4 glass-card rounded-2xl p-2.5 sm:p-4 flex flex-col justify-between min-h-[146px] sm:min-h-[168px]">
          <div className="flex flex-col items-center text-center gap-1">
            <div className={`w-8 h-8 rounded-xl border flex items-center justify-center ${primaryIconBgClass}`}>
              <Wallet className="w-4 h-4" />
            </div>
            <span className="text-[11px] sm:text-xs text-slate-300 font-medium">
              رصيد {exchangeLabel}
            </span>
          </div>

          <div className="text-center my-1">
            <div className="text-xl sm:text-3xl font-bold tracking-tight text-white tabular-nums font-[family-name:var(--font-mono)]">
              {isAccountConnected ? account.totalWalletBalance.toFixed(2) : '--.--'}
            </div>
            <div className="text-[11px] text-slate-400 font-semibold tracking-wider">USDT</div>
          </div>

          {isAccountConnected ? (
            <div className={`flex items-center justify-center gap-1 text-[10px] sm:text-xs font-medium tabular-nums ${primaryTextClass}`}>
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
              ربط {exchangeLabel}
            </button>
          )}
        </div>

        {/* Center Circular Engine Gauge */}
        <div className="col-span-4 flex items-center justify-center">
          <div
            className={`relative w-[132px] h-[132px] sm:w-[172px] sm:h-[172px] rounded-full hero-gauge-ring flex flex-col items-center justify-center p-2.5 border-2 ${primaryBorderClass}`}
          >
            <svg
              viewBox="0 0 120 120"
              className={`absolute inset-0 w-full h-full -rotate-90 ${isScanning ? 'opacity-100' : 'opacity-40'}`}
            >
              <defs>
                <linearGradient id={`gaugeArc-${exchangeId}`} x1="0%" y1="0%" x2="100%" y2="100%">
                  <stop offset="0%" stopColor={isMexc ? '#1972ff' : '#10b981'} />
                  <stop offset="60%" stopColor={isMexc ? '#38bdf8' : '#22d3ee'} />
                  <stop offset="100%" stopColor={isMexc ? '#1972ff' : '#10b981'} stopOpacity="0.15" />
                </linearGradient>
              </defs>
              <circle
                cx="60"
                cy="60"
                r="57"
                fill="none"
                stroke={`url(#gaugeArc-${exchangeId})`}
                strokeWidth="3.5"
                strokeDasharray="270 90"
                strokeLinecap="round"
              />
            </svg>

            <div className="relative z-10 flex flex-col items-center text-center">
              <Rocket
                className={`w-5 h-5 sm:w-6 sm:h-6 mb-1 ${
                  isTradingActive ? primaryTextClass : 'text-cyan-300'
                }`}
              />
              <div className="text-xs sm:text-base font-bold text-white leading-tight">
                {engineHeadline}
              </div>
              <div className="text-[9px] sm:text-[11px] text-slate-300/85 mt-0.5 leading-tight max-w-[104px] sm:max-w-[130px] line-clamp-2">
                {engineSubline}
              </div>

              <div className="flex items-end justify-center gap-[2.5px] sm:gap-1 h-4 sm:h-5 mt-2">
                {EQUALIZER_WEIGHTS.map((w, idx) => (
                  <motion.span
                    key={idx}
                    className={`w-[2.5px] sm:w-[3px] rounded-full bg-gradient-to-t ${barGradientClass}`}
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
        className="glass-card rounded-2xl p-3.5 sm:p-4 cursor-pointer transition-transform active:scale-[0.99] hover:border-sky-400/40"
      >
        <div className="flex items-center justify-between gap-2 mb-3">
          <div className="flex items-center gap-2">
            <Crosshair className={`w-5 h-5 shrink-0 ${primaryTextClass}`} />
            <h2 className="text-sm sm:text-base font-bold text-white">
              أفضل فرصة حالية ({exchangeLabel})
            </h2>
          </div>

          <div className="flex items-center gap-1.5 text-xs font-semibold text-cyan-200">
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
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <div
              className={`relative w-14 h-14 sm:w-16 sm:h-16 rounded-full bg-gradient-to-br ${
                isMexc ? 'from-[#1972ff]/30 via-slate-950 to-sky-400/25 border-sky-400/60' : 'from-emerald-500/25 via-slate-900 to-cyan-500/25 border-emerald-400/60'
              } border-2 flex items-center justify-center shrink-0`}
            >
              <span className={`text-sm sm:text-base font-extrabold font-[family-name:var(--font-jakarta)] tracking-tight ${primaryTextClass}`}>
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
                <p className="text-xs text-slate-400 mt-0.5">بانتظار بيانات السوق الحية من {exchangeLabel}</p>
              )}
            </div>
          </div>

          <div className="border-r border-slate-700/70 pr-3 flex flex-col items-center gap-1.5 shrink-0">
            <div className="flex items-center gap-1 text-[11px] sm:text-xs text-slate-300">
              <span>اتجاه الصفقة</span>
              {bestOpportunity?.direction === 'SHORT' ? (
                <ArrowDown className="w-3.5 h-3.5 text-rose-400" />
              ) : bestOpportunity?.direction === 'LONG' ? (
                <ArrowUp className="w-3.5 h-3.5 text-emerald-400" />
              ) : (
                <Crosshair className="w-3.5 h-3.5 text-cyan-400" />
              )}
            </div>
            <div
              className={`min-w-[84px] sm:min-w-[100px] h-9 rounded-lg flex items-center justify-center font-bold text-sm tracking-wider font-[family-name:var(--font-jakarta)] border ${
                bestOpportunity?.direction === 'SHORT'
                  ? 'bg-rose-500/20 border-rose-400/60 text-rose-300'
                  : bestOpportunity?.direction === 'LONG'
                    ? 'bg-emerald-500/20 border-emerald-400/60 text-emerald-300'
                    : 'bg-cyan-500/15 border-cyan-400/50 text-cyan-200'
              }`}
            >
              {bestOpportunity?.direction === 'NEUTRAL' ? 'SCAN' : bestOpportunity?.direction ?? 'SCAN'}
            </div>
          </div>
        </div>

        {/* Live Multi-Pair Scanner Watchlist Strip */}
        {data.topCandidates && data.topCandidates.length > 1 && (
          <div className="mt-3 pt-3 border-t border-slate-800/80">
            <div className="flex items-center justify-between text-[11px] text-slate-400 mb-2">
              <span>أزواج {exchangeLabel} قيد المراقبة اللحظية ({data.topCandidates.length})</span>
              <span className="text-cyan-300/90">فرز تلقائي بالسيولة والانتشار</span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {data.topCandidates.slice(0, 6).map((cand) => {
                const isBest = bestOpportunity?.symbol === cand.symbol;
                return (
                  <div
                    key={cand.symbol}
                    className={`rounded-xl px-2.5 py-2 border transition-colors ${
                      isBest
                        ? isMexc
                          ? 'bg-[#1972ff]/12 border-[#1972ff]/50'
                          : 'bg-emerald-500/12 border-emerald-400/45'
                        : 'bg-slate-900/55 border-slate-800/80'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span
                        dir="ltr"
                        className="text-xs font-bold text-white font-[family-name:var(--font-jakarta)] truncate"
                      >
                        {formatSymbolDisplay(cand.symbol)}
                      </span>
                      <span
                        dir="ltr"
                        className={`text-[11px] font-bold tabular-nums font-[family-name:var(--font-mono)] ${
                          cand.priceChangePct24h >= 0 ? 'text-emerald-400' : 'text-rose-400'
                        }`}
                      >
                        {cand.priceChangePct24h >= 0 ? '+' : ''}
                        {cand.priceChangePct24h.toFixed(1)}%
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-1 mt-1 text-[10px] text-slate-400 font-[family-name:var(--font-mono)] tabular-nums">
                      <span dir="ltr">
                        {cand.markPrice >= 100
                          ? cand.markPrice.toFixed(1)
                          : cand.markPrice >= 1
                            ? cand.markPrice.toFixed(3)
                            : cand.markPrice.toFixed(5)}
                      </span>
                      <span dir="ltr" className="text-cyan-300/85">
                        {cand.scannerScore.toFixed(0)}pt
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* =====================================================================
          3-COLUMN TRADE PARAMETERS BAR
         ===================================================================== */}
      <div className="glass-card rounded-2xl px-3 py-3 grid grid-cols-3 divide-x divide-x-reverse divide-slate-700/60 text-center">
        <div className="px-1">
          <div className="flex items-center justify-center gap-1 text-[11px] sm:text-xs text-slate-300">
            <ShieldCheck className={`w-3.5 h-3.5 shrink-0 ${primaryTextClass}`} />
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
            <BarChart3 className={`w-3.5 h-3.5 shrink-0 ${primaryTextClass}`} />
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
          DIAGNOSTIC NOTICE (Last risk rejection or small-account minNotional constraint)
         ===================================================================== */}
      {(() => {
        const latestRejectedDb = data.recentSignals?.find((s) => s.status === 'REJECTED_RISK' && s.rejection_reason);
        const rejectionReason = data.lastSignalRejection?.reason ?? latestRejectedDb?.rejection_reason ?? null;
        const rejectionSymbol = data.lastSignalRejection?.symbol ?? latestRejectedDb?.symbol ?? null;
        const smallOrderWarning =
          isAccountConnected &&
          estimatedPositionNotional !== null &&
          estimatedPositionNotional > 0 &&
          estimatedPositionNotional < 20;

        if (!rejectionReason && !smallOrderWarning) return null;

        return (
          <div className="rounded-xl bg-amber-500/10 border border-amber-400/35 px-3.5 py-2.5 text-xs text-amber-100 space-y-1">
            {smallOrderWarning && (
              <div>
                <span className="font-bold text-amber-300">ملاحظة حجم الصفقة الحية: </span>
                <span>
                  رصيدك الحالي ({account.availableBalance.toFixed(2)} USDT) مع مخاطرة {settings.maxRiskPerTradePct.toFixed(1)}% يعطي مركزاً بحدود{' '}
                  <span dir="ltr" className="font-mono font-bold">{estimatedPositionNotional.toFixed(2)} USDT</span> — العقود التي حدّها الأدنى أكبر (مثل BTC=100 / ETH=20) تُرفض تلقائياً بينما العقود ذات الحد الأدنى 5 USDT فقط تبقى متاحة.
                </span>
              </div>
            )}
            {rejectionReason && (
              <div className="text-[11px] text-amber-200/90">
                <span className="font-semibold text-amber-300">
                  آخر سبب رفض إشارة{rejectionSymbol ? ` (${formatSymbolDisplay(rejectionSymbol)})` : ''}:{' '}
                </span>
                <span dir="ltr" className="font-mono">{rejectionReason}</span>
              </div>
            )}
          </div>
        );
      })()}

      {/* =====================================================================
          AUTONOMOUS PAPER TRADING & ML INTELLIGENCE STRIP (Per Exchange)
         ===================================================================== */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <button
          type="button"
          onClick={onOpenHistory}
          className="glass-card rounded-2xl p-3.5 text-right hover:border-sky-400/40 transition-colors"
        >
          <div className="flex items-center justify-between mb-2">
            <div className="flex items-center gap-1.5 text-xs font-bold text-white">
              <Bot className={`w-4 h-4 ${primaryTextClass}`} />
              <span>التداول الورقي الذاتي ({exchangeLabel})</span>
            </div>
            <span className="text-[11px] text-cyan-300">نشط تلقائياً</span>
          </div>
          <div className="grid grid-cols-3 gap-2 text-center text-xs tabular-nums">
            <div>
              <div className="text-[10px] text-slate-400">رصيد المحاكاة</div>
              <div dir="ltr" className="font-bold text-white font-[family-name:var(--font-mono)] mt-0.5">
                {paperAcct ? paperAcct.walletBalance.toFixed(2) : '1000.00'}
              </div>
            </div>
            <div>
              <div className="text-[10px] text-slate-400">الربح الورقي</div>
              <div
                dir="ltr"
                className={`font-bold font-[family-name:var(--font-mono)] mt-0.5 ${
                  (paperAcct?.realizedPnl ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'
                }`}
              >
                {(paperAcct?.realizedPnl ?? 0) >= 0 ? '+' : ''}
                {(paperAcct?.realizedPnl ?? 0).toFixed(2)}
              </div>
            </div>
            <div>
              <div className="text-[10px] text-slate-400">الصفقات / النجاح</div>
              <div dir="ltr" className="font-bold text-cyan-300 font-[family-name:var(--font-mono)] mt-0.5">
                {paperAcct?.tradesCount ?? 0} · {paperWinRate.toFixed(0)}%
              </div>
            </div>
          </div>
        </button>

        <button
          type="button"
          onClick={onOpenStats}
          className="glass-card-cyan rounded-2xl p-3.5 text-right hover:border-cyan-400/45 transition-colors"
        >
          {(() => {
            const activeMlModel = data.mlModels.find((m) => m.is_active) ?? null;
            const statusText = mlStatus?.lastTrainingStatus ?? (activeMlModel ? 'PROMOTED' : 'IDLE');
            const reasonText =
              mlStatus?.lastTrainingReason ??
              (activeMlModel
                ? `النموذج النشط: ${activeMlModel.version}`
                : 'جدولة Walk-Forward تعمل ذاتياً بالخلفية.');
            const psiVal = mlStatus?.driftPsi ?? (activeMlModel ? Number(activeMlModel.drift_psi ?? 0) : 0);
            return (
              <>
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center gap-1.5 text-xs font-bold text-white">
                    <Brain className="w-4 h-4 text-cyan-400" />
                    <span>التدريب الذاتي والانجراف ({exchangeLabel})</span>
                  </div>
                  <span dir="ltr" className="text-[11px] font-mono text-slate-300">
                    {statusText}
                  </span>
                </div>
                <div className="flex items-center justify-between text-xs text-slate-300 gap-2">
                  <span className="truncate">{reasonText}</span>
                  <span dir="ltr" className="font-mono text-[11px] text-emerald-300 whitespace-nowrap shrink-0 tabular-nums">
                    PSI {psiVal.toFixed(2)}
                  </span>
                </div>
              </>
            );
          })()}
        </button>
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
              <span>الصفقات الحية</span>
            </div>
            <ChevronLeft className="w-4 h-4 text-slate-400" />
          </div>
          <div className="text-2xl sm:text-3xl font-bold text-white text-center my-2 tabular-nums font-[family-name:var(--font-mono)]">
            {openPositions.length}
          </div>
          <div className="h-1 w-full rounded-full bg-slate-800 overflow-hidden">
            <div
              className={`h-full bg-gradient-to-r ${barGradientClass} rounded-full transition-all`}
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
              <span>إجمالي الأرباح الحية</span>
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
            <List className={`w-4 h-4 ${primaryTextClass}`} />
            <span>آخر صفقة مغلقة ({exchangeLabel})</span>
          </div>
        </div>

        {lastTrade ? (
          <div className="flex items-center justify-between gap-2 text-xs sm:text-sm">
            <div
              className={`flex items-center gap-1.5 font-semibold ${
                lastTrade.outcome === 'WIN' ? 'text-emerald-300' : 'text-rose-300'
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
                {formatSymbolDisplay(lastTrade.symbol)}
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
            لا توجد صفقات حية مغلقة مسجلة بعد على {exchangeLabel} — التداول الورقي الذاتي يعمل ويسجل نتائجه باستمرار.
          </div>
        )}
      </div>
    </div>
  );
}
