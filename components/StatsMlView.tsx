'use client';

import React, { useState } from 'react';
import { Activity, Bot, Brain, RefreshCw, RotateCcw, TrendingUp } from 'lucide-react';
import { SparklineSvg } from './SparklineSvg';
import type { DashboardData, ExchangeId } from './types';

interface StatsMlViewProps {
  exchangeId: ExchangeId;
  data: DashboardData;
  sessionToken?: string | null;
  onAuthRequired?: (requiresSetup?: boolean, error?: string) => void;
  onRefresh: () => Promise<void>;
}

export function StatsMlView({ exchangeId, data, sessionToken, onAuthRequired, onRefresh }: StatsMlViewProps) {
  const [training, setTraining] = useState(false);
  const [backtesting, setBacktesting] = useState(false);
  const [trainResult, setTrainResult] = useState<string | null>(null);
  const [backtestReport, setBacktestReport] = useState<{
    symbol: string;
    candles1mCount: number;
    trades: number;
    winRate: number;
    profitFactor: number;
    netPnlUsdt: number;
    maxDrawdownPct: number;
    earlyExitsCount: number;
    profitProtectionsCount: number;
    baselinePf: number;
    baselineNetPnl: number;
  } | null>(null);
  const [rollingBack, setRollingBack] = useState<string | null>(null);

  const exchangeLabel = exchangeId === 'mexc' ? 'MEXC' : 'Binance';
  const defaultSymbols = exchangeId === 'mexc' ? ['BTC_USDT', 'ETH_USDT'] : ['BTCUSDT', 'ETHUSDT'];

  const buildHeaders = (): Record<string, string> => ({
    'Content-Type': 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
  });

  const trades = React.useMemo(() => data.tradeHistory ?? [], [data.tradeHistory]);
  const wins = trades.filter((t) => t.outcome === 'WIN');
  const losses = trades.filter((t) => t.outcome === 'LOSS');
  const winRate = trades.length > 0 ? (wins.length / trades.length) * 100 : 0;

  const grossProfit = wins.reduce((s, t) => s + Math.max(0, Number(t.net_pnl)), 0);
  const grossLoss = losses.reduce((s, t) => s + Math.abs(Math.min(0, Number(t.net_pnl))), 0);
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? grossProfit : 0;
  const avgNetPnl = trades.length > 0 ? trades.reduce((s, t) => s + Number(t.net_pnl), 0) / trades.length : 0;

  const equityPoints = React.useMemo(() => {
    return [...trades].reverse().reduce<number[]>((acc, t) => {
      const prev = acc.length > 0 ? acc[acc.length - 1] : 0;
      acc.push(prev + Number(t.net_pnl));
      return acc;
    }, []);
  }, [trades]);

  const activeModel = data.mlModels.find((m) => m.is_active) ?? null;
  const paperAcct = data.paperTrading?.account;
  const paperWinRate =
    paperAcct && paperAcct.tradesCount > 0 ? (paperAcct.winsCount / paperAcct.tradesCount) * 100 : 0;

  const handleTrainModel = async () => {
    setTraining(true);
    setTrainResult(null);
    try {
      const resp = await fetch('/api/ml', {
        method: 'POST',
        headers: buildHeaders(),
        body: JSON.stringify({
          exchange: exchangeId,
          action: 'TRAIN_WALK_FORWARD',
          symbols: data.topCandidates?.slice(0, 4).map((c) => c.symbol) ?? defaultSymbols,
          bars1m: 3000,
        }),
      });
      const json = (await resp.json()) as {
        ok: boolean;
        authRequired?: boolean;
        requiresSetup?: boolean;
        version?: string;
        decisionReason?: string;
        error?: string;
        oosMetrics?: { rocAuc: number; brierScore: number; oosProfitFactor: number };
      };
      if (resp.status === 401) {
        onAuthRequired?.(json.requiresSetup, json.error);
        return;
      }
      if (!json.ok) {
        setTrainResult(`فشل التدريب (${exchangeLabel}): ${json.error}`);
      } else {
        setTrainResult(
          `${json.version}: AUC=${json.oosMetrics?.rocAuc} · Brier=${json.oosMetrics?.brierScore} — ${json.decisionReason}`
        );
        await onRefresh();
      }
    } catch (err) {
      setTrainResult(err instanceof Error ? err.message : 'خطأ في الاتصال');
    } finally {
      setTraining(false);
    }
  };

  const handlePaperReplay = async () => {
    setBacktesting(true);
    setTrainResult(null);
    try {
      const targetSym = data.topCandidates?.[0]?.symbol ?? defaultSymbols[0];
      const resp = await fetch('/api/ml', {
        method: 'POST',
        headers: buildHeaders(),
        body: JSON.stringify({
          exchange: exchangeId,
          action: 'PAPER_REPLAY_BACKTEST',
          symbols: [targetSym],
          bars1m: 1000,
        }),
      });
      const json = (await resp.json()) as {
        ok: boolean;
        authRequired?: boolean;
        requiresSetup?: boolean;
        symbol?: string;
        candles1mCount?: number;
        error?: string;
        replayReport?: {
          oosBacktestWithIntel: {
            totalTrades: number;
            winRate: number;
            profitFactor: number;
            netPnlUsdt: number;
            maxDrawdownPct: number;
            earlyExitsCount: number;
            profitProtectionsCount: number;
          };
          oosBacktestBaselineStatic: {
            profitFactor: number;
            netPnlUsdt: number;
          };
        };
      };
      if (resp.status === 401) {
        onAuthRequired?.(json.requiresSetup, json.error);
        return;
      }
      if (!json.ok || !json.replayReport) {
        setTrainResult(`فشل الاختبار التاريخي (${exchangeLabel}): ${json.error ?? 'بيانات غير كافية'}`);
      } else {
        const intelRes = json.replayReport.oosBacktestWithIntel;
        const baseRes = json.replayReport.oosBacktestBaselineStatic;
        setBacktestReport({
          symbol: json.symbol ?? targetSym,
          candles1mCount: json.candles1mCount ?? 0,
          trades: intelRes.totalTrades,
          winRate: intelRes.winRate,
          profitFactor: intelRes.profitFactor,
          netPnlUsdt: intelRes.netPnlUsdt,
          maxDrawdownPct: intelRes.maxDrawdownPct,
          earlyExitsCount: intelRes.earlyExitsCount,
          profitProtectionsCount: intelRes.profitProtectionsCount,
          baselinePf: baseRes.profitFactor,
          baselineNetPnl: baseRes.netPnlUsdt,
        });
      }
    } catch (err) {
      setTrainResult(err instanceof Error ? err.message : 'خطأ في الاتصال');
    } finally {
      setBacktesting(false);
    }
  };

  const handleRollback = async (version: string) => {
    setRollingBack(version);
    try {
      const resp = await fetch('/api/ml', {
        method: 'POST',
        headers: buildHeaders(),
        body: JSON.stringify({ exchange: exchangeId, action: 'ROLLBACK', targetVersion: version }),
      });
      if (resp.status === 401) {
        const j = (await resp.json().catch(() => ({}))) as { requiresSetup?: boolean; error?: string };
        onAuthRequired?.(j.requiresSetup, j.error);
        return;
      }
      await onRefresh();
    } finally {
      setRollingBack(null);
    }
  };

  const matchingRun =
    (activeModel ? data.mlTrainingRuns?.find((r) => r.candidate_version === activeModel.version) : undefined) ??
    data.mlTrainingRuns?.find((r) => r.promoted);

  const latestSegmentMetrics = matchingRun?.segment_metrics as
    | {
        byDirection?: Record<string, { rocAuc?: number; oosProfitFactor?: number; count?: number }>;
        byStrategy?: Record<string, { rocAuc?: number; oosProfitFactor?: number; count?: number }>;
        baseline?: { rocAuc?: number; oosProfitFactor?: number };
      }
    | undefined;

  return (
    <div className="space-y-4 pb-6">
      <div className="glass-card rounded-2xl p-4">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <TrendingUp className="w-5 h-5 text-emerald-400" />
            <h2 className="text-base font-bold text-white">
              أداء {exchangeLabel} والإحصائيات الفعلية
            </h2>
          </div>
          <span className="text-xs text-slate-400 tabular-nums">{trades.length} صفقة حية</span>
        </div>

        <div className="grid grid-cols-3 gap-2.5 text-center mb-4">
          <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-2.5">
            <div className="text-[11px] text-slate-400">نسبة النجاح</div>
            <div className="text-lg font-bold text-white tabular-nums mt-0.5">
              {winRate.toFixed(1)}%
            </div>
          </div>
          <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-2.5">
            <div className="text-[11px] text-slate-400">عامل الربح</div>
            <div className="text-lg font-bold text-emerald-400 tabular-nums mt-0.5">
              {profitFactor.toFixed(2)}
            </div>
          </div>
          <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-2.5">
            <div className="text-[11px] text-slate-400">متوسط الصفقة</div>
            <div
              dir="ltr"
              className={`text-lg font-bold tabular-nums mt-0.5 ${
                avgNetPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
              }`}
            >
              {avgNetPnl >= 0 ? '+' : ''}
              {avgNetPnl.toFixed(2)}
            </div>
          </div>
        </div>

        <div className="rounded-xl bg-slate-950/60 border border-slate-800/80 p-3">
          <div className="text-xs text-slate-400 mb-2">منحنى العائد التراكمي — {exchangeLabel} (USDT)</div>
          <SparklineSvg values={equityPoints} positive={avgNetPnl >= 0} height={68} />
        </div>
      </div>

      {/* Autonomous Paper Trading Summary */}
      {paperAcct && (
        <div className="glass-card rounded-2xl p-4 space-y-2.5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Bot className="w-4 h-4 text-cyan-400" />
              <h3 className="text-sm font-bold text-white">أداء التداول الورقي الذاتي ({exchangeLabel})</h3>
            </div>
            <span className="text-[11px] text-slate-400 tabular-nums">
              {paperAcct.tradesCount} صفقة · {paperWinRate.toFixed(1)}% نجاح
            </span>
          </div>
          <div className="grid grid-cols-4 gap-2 text-center text-xs tabular-nums">
            <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-2">
              <div className="text-[10px] text-slate-400">الرصيد الورقي</div>
              <div dir="ltr" className="font-bold text-white mt-0.5">
                {paperAcct.walletBalance.toFixed(2)}
              </div>
            </div>
            <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-2">
              <div className="text-[10px] text-slate-400">الصافي المحقق</div>
              <div
                dir="ltr"
                className={`font-bold mt-0.5 ${paperAcct.realizedPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}
              >
                {paperAcct.realizedPnl >= 0 ? '+' : ''}
                {paperAcct.realizedPnl.toFixed(2)}
              </div>
            </div>
            <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-2">
              <div className="text-[10px] text-slate-400">الربح العائم</div>
              <div dir="ltr" className="font-bold text-cyan-300 mt-0.5">
                {paperAcct.unrealizedPnl >= 0 ? '+' : ''}
                {paperAcct.unrealizedPnl.toFixed(2)}
              </div>
            </div>
            <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-2">
              <div className="text-[10px] text-slate-400">الرسوم المقدرة</div>
              <div dir="ltr" className="font-bold text-amber-300 mt-0.5">
                {paperAcct.totalCommission.toFixed(2)}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Machine Learning Pipeline & Calibration Card */}
      <div className="glass-card-cyan rounded-2xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Brain className="w-5 h-5 text-cyan-400" />
            <div>
              <h3 className="text-sm sm:text-base font-bold text-white">
                محرك التعلم الآلي المستقل ({exchangeLabel})
              </h3>
              <p className="text-[11px] text-slate-400">
                Purged Walk-Forward · Serialized Multi-Exchange Scheduler
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={backtesting}
              onClick={handlePaperReplay}
              className="flex items-center gap-1.5 rounded-xl bg-emerald-500/20 border border-emerald-400/40 px-3 py-2 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/30 disabled:opacity-50 min-h-[40px] whitespace-nowrap shrink-0"
            >
              <Activity className={`w-3.5 h-3.5 ${backtesting ? 'animate-spin' : ''}`} />
              <span>{backtesting ? 'اختبار تاريخي...' : 'Paper Replay OOS'}</span>
            </button>
            <button
              type="button"
              disabled={training}
              onClick={handleTrainModel}
              className="flex items-center gap-1.5 rounded-xl bg-cyan-500/20 border border-cyan-400/40 px-3 py-2 text-xs font-semibold text-cyan-200 hover:bg-cyan-500/30 disabled:opacity-50 min-h-[40px] whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${training ? 'animate-spin' : ''}`} />
              <span>{training ? 'جاري التدريب...' : 'تدريب الآن'}</span>
            </button>
          </div>
        </div>

        {data.mlStatus && (
          <div className="rounded-xl bg-slate-900/75 border border-slate-800 px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2">
            <span className="text-slate-300">{data.mlStatus.lastTrainingReason}</span>
            <span dir="ltr" className="font-mono text-[11px] text-cyan-300 tabular-nums">
              {data.mlStatus.lastTrainingStatus} · {data.mlStatus.samplesCount} samples ({data.mlStatus.realTradeSamplesCount} closed) · Drift {data.mlStatus.driftStatus}
            </span>
          </div>
        )}

        {trainResult && (
          <div className="rounded-xl bg-emerald-950/50 border border-emerald-500/30 p-2.5 text-xs text-emerald-200">
            {trainResult}
          </div>
        )}

        {backtestReport && (
          <div className="rounded-xl bg-slate-900/80 border border-emerald-400/30 p-3 text-xs space-y-2">
            <div className="flex items-center justify-between font-bold text-emerald-300">
              <span>نتائج Paper Replay التاريخي ({backtestReport.symbol})</span>
              <span dir="ltr">{backtestReport.candles1mCount} 1m bars</span>
            </div>
            <div className="grid grid-cols-3 gap-2 text-center tabular-nums">
              <div className="rounded bg-slate-950/70 p-2">
                <div className="text-[10px] text-slate-400">الصفقات / النجاح</div>
                <div className="font-bold text-white">
                  {backtestReport.trades} · {(backtestReport.winRate * 100).toFixed(1)}%
                </div>
              </div>
              <div className="rounded bg-slate-950/70 p-2">
                <div className="text-[10px] text-slate-400">PF (الذكي vs الثابت)</div>
                <div dir="ltr" className="font-bold text-cyan-300">
                  {backtestReport.profitFactor.toFixed(2)} vs {backtestReport.baselinePf.toFixed(2)}
                </div>
              </div>
              <div className="rounded bg-slate-950/70 p-2">
                <div className="text-[10px] text-slate-400">صافي العائد / DD</div>
                <div dir="ltr" className="font-bold text-emerald-300">
                  {backtestReport.netPnlUsdt >= 0 ? '+' : ''}
                  {backtestReport.netPnlUsdt.toFixed(2)} ({backtestReport.maxDrawdownPct}%)
                </div>
              </div>
            </div>
          </div>
        )}

        {activeModel ? (
          <div className="space-y-3">
            <div className="flex items-center justify-between text-xs border-b border-slate-800 pb-2">
              <span className="text-slate-400">النموذج النشط ({exchangeLabel}):</span>
              <span dir="ltr" className="font-mono text-emerald-300 font-semibold">
                {activeModel.version}
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center">
              <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-2">
                <div className="text-[11px] text-slate-400">ROC-AUC</div>
                <div className="text-sm font-bold text-white tabular-nums">
                  {Number(activeModel.roc_auc).toFixed(3)}
                </div>
              </div>
              <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-2">
                <div className="text-[11px] text-slate-400">Brier Score</div>
                <div className="text-sm font-bold text-cyan-300 tabular-nums">
                  {Number(activeModel.brier_score).toFixed(4)}
                </div>
              </div>
              <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-2">
                <div className="text-[11px] text-slate-400">F1 / Precision</div>
                <div className="text-sm font-bold text-emerald-300 tabular-nums">
                  {Number(activeModel.f1_score).toFixed(2)} / {Number(activeModel.precision_score).toFixed(2)}
                </div>
              </div>
              <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-2">
                <div className="text-[11px] text-slate-400">Drift (PSI)</div>
                <div
                  className={`text-sm font-bold tabular-nums ${
                    Number(activeModel.drift_psi) > 0.25 ? 'text-amber-400' : 'text-emerald-400'
                  }`}
                >
                  {Number(activeModel.drift_psi).toFixed(3)}
                </div>
              </div>
            </div>

            {latestSegmentMetrics?.byDirection && latestSegmentMetrics?.byStrategy && (
              <div className="grid grid-cols-2 gap-2 text-[11px]">
                <div className="rounded-lg bg-slate-900/60 border border-slate-800 p-2">
                  <div className="text-slate-400">LONG vs SHORT (OOS AUC)</div>
                  <div dir="ltr" className="font-mono text-white mt-0.5">
                    L: {Number(latestSegmentMetrics.byDirection.LONG?.rocAuc ?? 0).toFixed(2)} ({latestSegmentMetrics.byDirection.LONG?.count ?? 0}) · S: {Number(latestSegmentMetrics.byDirection.SHORT?.rocAuc ?? 0).toFixed(2)} ({latestSegmentMetrics.byDirection.SHORT?.count ?? 0})
                  </div>
                </div>
                <div className="rounded-lg bg-slate-900/60 border border-slate-800 p-2">
                  <div className="text-slate-400">Baseline PF vs Momentum</div>
                  <div dir="ltr" className="font-mono text-cyan-300 mt-0.5">
                    Base: {Number(latestSegmentMetrics.baseline?.oosProfitFactor ?? 0).toFixed(2)} · Mom: {Number(latestSegmentMetrics.byStrategy.MOMENTUM_HARVEST?.oosProfitFactor ?? 0).toFixed(2)}
                  </div>
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="rounded-xl bg-slate-900/60 border border-slate-800 p-3 text-xs text-slate-300">
            لم يتم ترقية نموذج GBDT محفوظ لمنصة {exchangeLabel} بعد — يعمل المحرك تلقائياً على دورة التدريب المجدولة ويمكنك أيضاً تشغيلها يدوياً أعلاه.
          </div>
        )}

        {data.mlModels.length > 0 && (data.mlModels.length > 1 || !activeModel) && (
          <div className="space-y-1.5 pt-1">
            <div className="text-xs text-slate-400 font-medium">سجل النسخ والتراجع ({exchangeLabel})</div>
            {data.mlModels.slice(0, 4).map((m) => (
              <div
                key={m.version}
                className="flex items-center justify-between rounded-xl bg-slate-900/50 border border-slate-800/80 px-3 py-2 text-xs"
              >
                <div>
                  <span dir="ltr" className="font-mono text-slate-200">
                    {m.version}
                  </span>
                  <span className="text-slate-400 mr-2 tabular-nums">
                    AUC {Number(m.roc_auc).toFixed(2)} · PF {Number(m.oos_profit_factor).toFixed(2)}
                  </span>
                </div>
                {m.is_active ? (
                  <span className="text-emerald-400 font-semibold">نشط</span>
                ) : (
                  <button
                    type="button"
                    disabled={rollingBack === m.version}
                    onClick={() => handleRollback(m.version)}
                    className="flex items-center gap-1 text-cyan-300 hover:text-cyan-200 px-2 py-1"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>تفعيل</span>
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Live Scanner Universe Table */}
      <div className="glass-card rounded-2xl p-4">
        <div className="flex items-center gap-2 mb-3">
          <Activity className="w-4 h-4 text-emerald-400" />
          <h3 className="text-sm font-bold text-white">أفضل عقود {exchangeLabel} في الماسح</h3>
        </div>
        {data.topCandidates && data.topCandidates.length > 0 ? (
          <div className="space-y-2">
            {data.topCandidates.slice(0, 6).map((c) => (
              <div
                key={c.symbol}
                className="flex items-center justify-between rounded-xl bg-slate-900/60 border border-slate-800/80 px-3 py-2 text-xs"
              >
                <div>
                  <div dir="ltr" className="font-bold text-white font-[family-name:var(--font-jakarta)]">
                    {c.symbol}
                  </div>
                  <div className="text-[11px] text-slate-400 tabular-nums">
                    Spread {c.spreadBps} bps · Funding {(c.fundingRate * 100).toFixed(4)}%
                  </div>
                </div>
                <div className="text-left">
                  <div
                    dir="ltr"
                    className={`font-bold tabular-nums font-[family-name:var(--font-mono)] ${
                      c.priceChangePct24h >= 0 ? 'text-emerald-400' : 'text-rose-400'
                    }`}
                  >
                    {c.priceChangePct24h >= 0 ? '+' : ''}
                    {c.priceChangePct24h.toFixed(2)}%
                  </div>
                  <div className="text-[11px] text-cyan-300 tabular-nums">Score {c.scannerScore}</div>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-xs text-slate-400">لا توجد بيانات مسح متاحة حالياً.</p>
        )}
      </div>

      {/* Strategy & Market Regime Breakdown */}
      {data.strategyMetrics && data.strategyMetrics.length > 0 && (
        <div className="glass-card rounded-2xl p-4 space-y-2.5">
          <h3 className="text-sm font-bold text-white">أداء الاستراتيجيات حسب نظام السوق</h3>
          <div className="space-y-2">
            {data.strategyMetrics.map((m, idx) => (
              <div
                key={`${m.strategy}-${m.market_regime}-${idx}`}
                className="flex items-center justify-between rounded-xl bg-slate-900/60 border border-slate-800 px-3 py-2 text-xs"
              >
                <div>
                  <div dir="ltr" className="font-semibold text-white">
                    {m.strategy} · {m.market_regime}
                  </div>
                  <div className="text-[11px] text-slate-400 tabular-nums">
                    {m.trades_count} صفقات · نجاح {(Number(m.win_rate) * 100).toFixed(1)}% · PF{' '}
                    {Number(m.profit_factor).toFixed(2)}
                  </div>
                </div>
                <div
                  dir="ltr"
                  className={`font-bold tabular-nums font-[family-name:var(--font-mono)] ${
                    Number(m.net_pnl) >= 0 ? 'text-emerald-400' : 'text-rose-400'
                  }`}
                >
                  {Number(m.net_pnl) >= 0 ? '+' : ''}
                  {Number(m.net_pnl).toFixed(2)} USDT
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Walk-Forward ML Training Runs Audit Trail */}
      {data.mlTrainingRuns && data.mlTrainingRuns.length > 0 && (
        <div className="glass-card-cyan rounded-2xl p-4 space-y-2">
          <h3 className="text-sm font-bold text-white">سجل دورات التدريب والتحقق الزمني ({exchangeLabel})</h3>
          <div className="space-y-1.5">
            {data.mlTrainingRuns.map((run) => (
              <div
                key={run.id}
                className="rounded-xl bg-slate-900/60 border border-slate-800 px-3 py-2 text-xs space-y-0.5"
              >
                <div className="flex items-center justify-between">
                  <span dir="ltr" className="font-mono text-slate-200">
                    {run.candidate_version}
                  </span>
                  <span
                    className={`font-semibold text-[11px] ${
                      run.promoted ? 'text-emerald-300' : 'text-slate-400'
                    }`}
                  >
                    {run.promoted ? 'تمت الترقية' : 'محتفظ بالبطل الحالي'}
                  </span>
                </div>
                <div className="text-[11px] text-slate-400">{run.decision_reason}</div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
