'use client';

import React, { useState } from 'react';
import { AlertTriangle, Bot, CheckCircle2, Clock, FileText, Layers, XCircle } from 'lucide-react';
import type { DashboardData, ExchangeId } from './types';

interface HistoryViewProps {
  exchangeId: ExchangeId;
  data: DashboardData;
  onClosePosition: (symbol: string) => Promise<void>;
}

export function HistoryView({ exchangeId, data, onClosePosition }: HistoryViewProps) {
  const [subTab, setSubTab] = useState<'paper' | 'trades' | 'positions' | 'signals' | 'risk'>('paper');
  const [closingSymbol, setClosingSymbol] = useState<string | null>(null);
  const exchangeLabel = exchangeId === 'mexc' ? 'MEXC' : 'Binance';

  const paperPositions = data.paperTrading?.openPositions ?? [];
  const paperTrades = data.paperTrading?.recentTrades ?? [];

  const handleClose = async (symbol: string) => {
    setClosingSymbol(symbol);
    try {
      await onClosePosition(symbol);
    } finally {
      setClosingSymbol(null);
    }
  };

  return (
    <div className="space-y-4 pb-6">
      {/* Sub-filter Segmented Tabs */}
      <div className="grid grid-cols-5 gap-1 p-1 rounded-2xl bg-slate-900/80 border border-slate-800 text-[11px]">
        <button
          type="button"
          onClick={() => setSubTab('paper')}
          className={`py-2 px-1 rounded-xl font-semibold transition-colors min-h-[40px] whitespace-nowrap truncate ${
            subTab === 'paper'
              ? 'bg-sky-500/20 text-sky-300 border border-sky-400/35'
              : 'text-slate-400 hover:text-white'
          }`}
        >
          الورقي ({paperTrades.length})
        </button>
        <button
          type="button"
          onClick={() => setSubTab('trades')}
          className={`py-2 px-1 rounded-xl font-semibold transition-colors min-h-[40px] whitespace-nowrap truncate ${
            subTab === 'trades'
              ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-400/30'
              : 'text-slate-400 hover:text-white'
          }`}
        >
          الحية ({data.tradeHistory.length})
        </button>
        <button
          type="button"
          onClick={() => setSubTab('positions')}
          className={`py-2 px-1 rounded-xl font-semibold transition-colors min-h-[40px] whitespace-nowrap truncate ${
            subTab === 'positions'
              ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-400/30'
              : 'text-slate-400 hover:text-white'
          }`}
        >
          المفتوحة ({data.openPositions.length})
        </button>
        <button
          type="button"
          onClick={() => setSubTab('signals')}
          className={`py-2 px-1 rounded-xl font-semibold transition-colors min-h-[40px] whitespace-nowrap truncate ${
            subTab === 'signals'
              ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-400/30'
              : 'text-slate-400 hover:text-white'
          }`}
        >
          الإشارات
        </button>
        <button
          type="button"
          onClick={() => setSubTab('risk')}
          className={`py-2 px-1 rounded-xl font-semibold transition-colors min-h-[40px] whitespace-nowrap truncate ${
            subTab === 'risk'
              ? 'bg-amber-500/20 text-amber-300 border border-amber-400/30'
              : 'text-slate-400 hover:text-white'
          }`}
        >
          المخاطر
        </button>
      </div>

      {subTab === 'paper' && (
        <div className="space-y-3">
          <div className="glass-card rounded-2xl p-4 space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Bot className="w-4 h-4 text-sky-400" />
                <h2 className="text-sm font-bold text-white">
                  مراكز التداول الورقي المفتوحة ({exchangeLabel})
                </h2>
              </div>
              <span className="text-xs text-slate-400 tabular-nums">{paperPositions.length} مفتوحة</span>
            </div>

            {paperPositions.length === 0 ? (
              <p className="text-xs text-slate-400 py-3 text-center">
                لا توجد مراكز ورقية مفتوحة لحظياً — يفتح المحرك الصفقات تلقائياً عند ظهور إشارات {exchangeLabel}.
              </p>
            ) : (
              paperPositions.map((p) => {
                const entry = p.entryPrice ?? p.entry_price ?? 0;
                const mark = p.markPrice ?? p.mark_price ?? entry;
                const unreal = p.unrealizedPnl ?? p.unrealized_pnl ?? 0;
                const contractSz = p.contractSize ?? p.contract_size ?? 1;
                return (
                  <div
                    key={p.id}
                    className="rounded-xl bg-slate-900/70 border border-slate-800 p-3 text-xs space-y-1.5"
                  >
                    <div className="flex items-center justify-between">
                      <span dir="ltr" className="font-bold text-white font-[family-name:var(--font-jakarta)]">
                        {p.symbol} · {p.direction} · {p.leverage}x
                      </span>
                      <span
                        dir="ltr"
                        className={`font-bold tabular-nums font-[family-name:var(--font-mono)] ${
                          unreal >= 0 ? 'text-emerald-400' : 'text-rose-400'
                        }`}
                      >
                        {unreal >= 0 ? '+' : ''}
                        {Number(unreal).toFixed(4)} USDT
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-400 tabular-nums">
                      دخول {Number(entry).toFixed(5)} · حالي {Number(mark).toFixed(5)} · الكمية {p.quantity} (حجم العقد {contractSz})
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div className="glass-card-cyan rounded-2xl p-4 space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <FileText className="w-4 h-4 text-emerald-400" />
                <h2 className="text-sm font-bold text-white">سجل الصفقات الورقية المغلقة ({exchangeLabel})</h2>
              </div>
              <span className="text-xs text-slate-400 tabular-nums">{paperTrades.length} صفقة</span>
            </div>

            {paperTrades.length === 0 ? (
              <p className="text-xs text-slate-400 py-3 text-center">
                لم تغلق أي صفقة ورقية على {exchangeLabel} بعد.
              </p>
            ) : (
              paperTrades.map((t) => {
                const entry = t.entryPrice ?? t.entry_price ?? 0;
                const exit = t.exitPrice ?? t.exit_price ?? 0;
                const netPnl = t.netPnl ?? t.net_pnl ?? 0;
                const rMult = t.rMultiple ?? t.r_multiple ?? 0;
                const reason = t.exitReason ?? t.exit_reason ?? '';
                return (
                  <div
                    key={t.id}
                    className="rounded-xl bg-slate-900/65 border border-slate-800/80 p-3 flex items-center justify-between gap-2 text-xs"
                  >
                    <div className="flex items-center gap-2">
                      {t.outcome === 'WIN' ? (
                        <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                      ) : (
                        <XCircle className="w-4 h-4 text-rose-400 shrink-0" />
                      )}
                      <div>
                        <div dir="ltr" className="font-bold text-white font-[family-name:var(--font-jakarta)]">
                          {t.symbol} · {t.direction} · {t.leverage}x
                        </div>
                        <div className="text-[11px] text-slate-400 tabular-nums">
                          {Number(entry).toFixed(5)} → {Number(exit).toFixed(5)} · {reason}
                        </div>
                      </div>
                    </div>

                    <div className="text-left tabular-nums">
                      <div
                        dir="ltr"
                        className={`font-bold font-[family-name:var(--font-mono)] ${
                          Number(netPnl) >= 0 ? 'text-emerald-400' : 'text-rose-400'
                        }`}
                      >
                        {Number(netPnl) >= 0 ? '+' : ''}
                        {Number(netPnl).toFixed(4)} USDT
                      </div>
                      <div dir="ltr" className="text-[10px] text-cyan-300 font-mono">
                        {Number(rMult).toFixed(2)} R
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {subTab === 'trades' && (
        <div className="glass-card rounded-2xl p-4 space-y-2.5">
          <div className="flex items-center gap-2 mb-1">
            <FileText className="w-4 h-4 text-emerald-400" />
            <h2 className="text-sm font-bold text-white">سجل الصفقات الحية المنفذة ({exchangeLabel})</h2>
          </div>

          {data.tradeHistory.length === 0 ? (
            <p className="text-xs text-slate-400 py-4 text-center">
              لا توجد صفقات حية مغلقة حتى الآن على {exchangeLabel}.
            </p>
          ) : (
            data.tradeHistory.map((t) => (
              <div
                key={t.id}
                className="rounded-xl bg-slate-900/65 border border-slate-800/80 p-3 flex items-center justify-between gap-2 text-xs"
              >
                <div className="flex items-center gap-2">
                  {t.outcome === 'WIN' ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                  ) : (
                    <XCircle className="w-4 h-4 text-rose-400 shrink-0" />
                  )}
                  <div>
                    <div dir="ltr" className="font-bold text-white font-[family-name:var(--font-jakarta)]">
                      {t.symbol} · {t.direction} · {t.leverage}x
                    </div>
                    <div className="text-[11px] text-slate-400 tabular-nums">
                      دخول {Number(t.entry_price).toFixed(5)} → خروج {Number(t.exit_price).toFixed(5)}
                    </div>
                  </div>
                </div>

                <div className="text-left">
                  <div
                    dir="ltr"
                    className={`font-bold tabular-nums font-[family-name:var(--font-mono)] ${
                      Number(t.net_pnl) >= 0 ? 'text-emerald-400' : 'text-rose-400'
                    }`}
                  >
                    {Number(t.net_pnl) >= 0 ? '+' : ''}
                    {Number(t.net_pnl).toFixed(4)} USDT
                  </div>
                  <div className="text-[10px] text-slate-400">
                    عمولة {Number(t.total_commission).toFixed(4)}
                  </div>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {subTab === 'positions' && (
        <div className="glass-card-cyan rounded-2xl p-4 space-y-3">
          <div className="flex items-center gap-2">
            <Layers className="w-4 h-4 text-cyan-400" />
            <h2 className="text-sm font-bold text-white">المراكز الحية المفتوحة والأوامر ({exchangeLabel})</h2>
          </div>

          {data.openPositions.length === 0 ? (
            <p className="text-xs text-slate-400 py-4 text-center">
              لا توجد مراكز حية مفتوحة حالياً على حساب {exchangeLabel} Futures.
            </p>
          ) : (
            data.openPositions.map((p) => (
              <div
                key={p.symbol}
                className="rounded-xl bg-slate-900/75 border border-cyan-500/25 p-3 space-y-2 text-xs"
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span dir="ltr" className="font-bold text-white text-sm">
                      {p.symbol}
                    </span>
                    <span
                      className={`font-bold ${
                        p.direction === 'LONG' ? 'text-emerald-300' : 'text-rose-300'
                      }`}
                    >
                      {p.direction} {p.leverage}x
                    </span>
                  </div>
                  <div
                    dir="ltr"
                    className={`font-bold tabular-nums font-[family-name:var(--font-mono)] ${
                      p.unrealizedPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                    }`}
                  >
                    {p.unrealizedPnl >= 0 ? '+' : ''}
                    {p.unrealizedPnl.toFixed(4)} USDT
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-2 text-[11px] text-slate-300 tabular-nums">
                  <div>الدخول: {p.entryPrice}</div>
                  <div>المارك: {p.markPrice}</div>
                  <div>التصفية: {p.liquidationPrice}</div>
                </div>

                <button
                  type="button"
                  disabled={closingSymbol === p.symbol}
                  onClick={() => handleClose(p.symbol)}
                  className="w-full py-2 rounded-xl bg-rose-500/20 border border-rose-500/40 text-rose-200 font-semibold hover:bg-rose-500/30 disabled:opacity-50 min-h-[40px]"
                >
                  {closingSymbol === p.symbol ? 'جاري الإغلاق...' : 'إغلاق المركز فوراً (Market)'}
                </button>
              </div>
            ))
          )}

          {data.openOrders && data.openOrders.length > 0 && (
            <div className="pt-2 border-t border-slate-800/80 space-y-2">
              <div className="text-xs font-semibold text-cyan-300">
                أوامر الحماية والأهداف النشطة ({data.openOrders.length})
              </div>
              {data.openOrders.map((ord) => (
                <div
                  key={ord.orderId}
                  className="flex items-center justify-between rounded-xl bg-slate-900/60 border border-slate-800 px-3 py-2 text-[11px]"
                >
                  <div>
                    <span dir="ltr" className="font-bold text-white">
                      {ord.symbol} · {ord.type}
                    </span>
                    <span className="text-slate-400 mr-2">{ord.side}</span>
                  </div>
                  <div dir="ltr" className="font-mono text-slate-200 tabular-nums">
                    Qty {ord.origQty} @ {ord.stopPrice > 0 ? ord.stopPrice : ord.price}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {subTab === 'signals' && (
        <div className="glass-card rounded-2xl p-4 space-y-2">
          <div className="flex items-center gap-2 mb-1">
            <Clock className="w-4 h-4 text-emerald-400" />
            <h2 className="text-sm font-bold text-white">سجل قرارات الإشارات ({exchangeLabel})</h2>
          </div>
          {!data.recentSignals || data.recentSignals.length === 0 ? (
            <p className="text-xs text-slate-400 py-4 text-center">لا توجد إشارات مسجلة بعد.</p>
          ) : (
            data.recentSignals.map((s) => (
              <div
                key={s.id}
                className="rounded-xl bg-slate-900/60 border border-slate-800 p-2.5 text-xs space-y-1"
              >
                <div className="flex items-center justify-between">
                  <span dir="ltr" className="font-bold text-white">
                    {s.symbol} · {s.direction} · {s.strategy}
                  </span>
                  <span className="text-cyan-300 tabular-nums">
                    ML {(Number(s.calibrated_probability) * 100).toFixed(1)}% · R:R {Number(s.net_rr).toFixed(2)}
                  </span>
                </div>
                <div className="text-[11px] text-slate-400">
                  الحالة: {s.status} {s.rejection_reason ? `— ${s.rejection_reason}` : ''}
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {subTab === 'risk' && (
        <div className="glass-card rounded-2xl p-4 space-y-2">
          <div className="flex items-center gap-2 mb-1">
            <AlertTriangle className="w-4 h-4 text-amber-400" />
            <h2 className="text-sm font-bold text-white">أحداث إدارة المخاطر والحماية ({exchangeLabel})</h2>
          </div>
          {!data.riskEvents || data.riskEvents.length === 0 ? (
            <p className="text-xs text-slate-400 py-4 text-center">لا توجد تنبيهات مخاطر مسجلة.</p>
          ) : (
            data.riskEvents.map((ev) => (
              <div
                key={ev.id}
                className="rounded-xl bg-slate-900/60 border border-slate-800 p-2.5 text-xs"
              >
                <div className="font-semibold text-amber-300">
                  {ev.severity} · {ev.event_type}
                </div>
                <div className="text-slate-300 mt-0.5">{ev.message}</div>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
