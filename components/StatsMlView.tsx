'use client';

import React, { useState } from 'react';
import { Activity, Brain, RefreshCw, RotateCcw, TrendingUp } from 'lucide-react';
import { SparklineSvg } from './SparklineSvg';
import type { DashboardData } from './types';

interface StatsMlViewProps {
  data: DashboardData;
  onRefresh: () => Promise<void>;
}

export function StatsMlView({ data, onRefresh }: StatsMlViewProps) {
  const [training, setTraining] = useState(false);
  const [trainResult, setTrainResult] = useState<string | null>(null);
  const [rollingBack, setRollingBack] = useState<string | null>(null);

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

  const activeModel = data.mlModels.find((m) => m.is_active) ?? data.mlModels[0] ?? null;

  const handleTrainModel = async () => {
    setTraining(true);
    setTrainResult(null);
    try {
      const resp = await fetch('/api/ml', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'TRAIN_WALK_FORWARD',
          symbols: data.topCandidates?.slice(0, 2).map((c) => c.symbol) ?? ['BTCUSDT', 'ETHUSDT'],
        }),
      });
      const json = (await resp.json()) as {
        ok: boolean;
        version?: string;
        decisionReason?: string;
        error?: string;
        oosMetrics?: { rocAuc: number; brierScore: number; oosProfitFactor: number };
      };
      if (!json.ok) {
        setTrainResult(`فشل التدريب: ${json.error}`);
      } else {
        setTrainResult(
          `${json.version}: AUC=${json.oosMetrics?.rocAuc} | Brier=${json.oosMetrics?.brierScore} — ${json.decisionReason}`
        );
        await onRefresh();
      }
    } catch (err) {
      setTrainResult(err instanceof Error ? err.message : 'خطأ في الاتصال');
    } finally {
      setTraining(false);
    }
  };

  const handleRollback = async (version: string) => {
    setRollingBack(version);
    try {
      await fetch('/api/ml', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'ROLLBACK', targetVersion: version }),
      });
      await onRefresh();
    } finally {
      setRollingBack(null);
    }
  };

  return (
    <div className="space-y-4 pb-6">
      <div className="glass-card rounded-2xl p-4">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <TrendingUp className="w-5 h-5 text-emerald-400" />
            <h2 className="text-base font-bold text-white">أداء المحرك والإحصائيات الفعلية</h2>
          </div>
          <span className="text-xs text-slate-400 tabular-nums">{trades.length} صفقة</span>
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
          <div className="text-xs text-slate-400 mb-2">منحنى العائد التراكمي (USDT)</div>
          <SparklineSvg values={equityPoints} positive={avgNetPnl >= 0} height={68} />
        </div>
      </div>

      {/* Machine Learning Pipeline & Calibration Card */}
      <div className="glass-card-cyan rounded-2xl p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Brain className="w-5 h-5 text-cyan-400" />
            <div>
              <h3 className="text-sm sm:text-base font-bold text-white">محرك التعلم الآلي (GBDT + Platt)</h3>
              <p className="text-[11px] text-slate-400">
                Purged Walk-Forward Validation · Zero Data Leakage
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={training}
            onClick={handleTrainModel}
            className="flex items-center gap-1.5 rounded-xl bg-cyan-500/20 border border-cyan-400/40 px-3 py-2 text-xs font-semibold text-cyan-200 hover:bg-cyan-500/30 disabled:opacity-50 min-h-[40px]"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${training ? 'animate-spin' : ''}`} />
            <span>{training ? 'جاري التدريب...' : 'تدريب Walk-Forward'}</span>
          </button>
        </div>

        {trainResult && (
          <div className="rounded-xl bg-emerald-950/50 border border-emerald-500/30 p-2.5 text-xs text-emerald-200">
            {trainResult}
          </div>
        )}

        {activeModel ? (
          <div className="space-y-3">
            <div className="flex items-center justify-between text-xs border-b border-slate-800 pb-2">
              <span className="text-slate-400">النموذج النشط:</span>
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
          </div>
        ) : (
          <div className="rounded-xl bg-slate-900/60 border border-slate-800 p-3 text-xs text-slate-300">
            لم يتم تدريب نموذج GBDT محفوظ في Supabase بعد. اضغط على «تدريب Walk-Forward» لبناء أول نموذج معاير على شموع Binance التاريخية الفعلية.
          </div>
        )}

        {data.mlModels.length > 1 && (
          <div className="space-y-1.5 pt-1">
            <div className="text-xs text-slate-400 font-medium">سجل النسخ والتراجع (Rollback)</div>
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
          <h3 className="text-sm font-bold text-white">أفضل عقود USDⓈ-M في الماسح</h3>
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
          <h3 className="text-sm font-bold text-white">سجل دورات التدريب والتحقق الزمني (Walk-Forward)</h3>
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
                    className={`px-2 py-0.5 rounded font-semibold text-[10px] ${
                      run.promoted
                        ? 'bg-emerald-500/20 text-emerald-300'
                        : 'bg-slate-700/60 text-slate-300'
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
