import crypto from 'node:crypto';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { floorToStep, formatByStep, roundToTick } from '../binance/filters';
import { BinanceApiError, type BinanceFuturesRestClient } from '../binance/rest-client';
import type { UserOrderTradeUpdate } from '../binance/ws-manager';
import { dispatchNotification } from '../notifications/push-service';
import type {
  ContractSpec,
  OpenPositionState,
  RiskEvaluation,
  SignalCandidate,
} from '../types';
import { logEvent } from '../utils/logger';

export class OrderExecutionManager {
  private pendingSymbols = new Set<string>();
  private openPositions = new Map<string, OpenPositionState>();
  private closedTradeSnapshots = new Map<string, OpenPositionState>();

  constructor(private readonly restClient: BinanceFuturesRestClient) {}

  public getOpenPositions(): OpenPositionState[] {
    return Array.from(this.openPositions.values());
  }

  public hasActiveOrderOrPending(symbol: string): boolean {
    return this.pendingSymbols.has(symbol);
  }

  public updateMarkPrice(symbol: string, markPrice: number): void {
    const pos = this.openPositions.get(symbol);
    if (!pos || pos.entryPrice <= 0) return;
    pos.markPrice = markPrice;
    pos.unrealizedPnl =
      pos.direction === 'LONG'
        ? (markPrice - pos.entryPrice) * pos.quantity
        : (pos.entryPrice - markPrice) * pos.quantity;

    const excursionPct =
      pos.direction === 'LONG'
        ? ((markPrice - pos.entryPrice) / pos.entryPrice) * 100
        : ((pos.entryPrice - markPrice) / pos.entryPrice) * 100;

    pos.mfePct = Math.max(pos.mfePct ?? 0, excursionPct);
    pos.maePct = Math.min(pos.maePct ?? 0, excursionPct);
  }

  public async reconcileWithBinance(): Promise<OpenPositionState[]> {
    if (!this.restClient.hasCredentials()) return [];
    const [binancePositions, openOrders] = await Promise.all([
      this.restClient.getPositionRisk(),
      this.restClient.getOpenOrders(),
    ]);

    const nextMap = new Map<string, OpenPositionState>();
    for (const bp of binancePositions) {
      const slOrder = openOrders.find(
        (o) => o.symbol === bp.symbol && o.type.includes('STOP') && o.reduceOnly
      );
      const tpOrder = openOrders.find(
        (o) => o.symbol === bp.symbol && o.type.includes('TAKE_PROFIT') && o.reduceOnly
      );

      const existing = this.openPositions.get(bp.symbol);
      nextMap.set(bp.symbol, {
        ...bp,
        stopLossPrice: slOrder?.stopPrice ?? existing?.stopLossPrice,
        takeProfit1Price: existing?.takeProfit1Price,
        takeProfit2Price: tpOrder?.stopPrice ?? existing?.takeProfit2Price,
        tp1Filled: existing?.tp1Filled ?? false,
        openedAt: existing?.openedAt ?? Date.now(),
        maePct: existing?.maePct ?? 0,
        mfePct: existing?.mfePct ?? 0,
        strategy: existing?.strategy,
        signalId: existing?.signalId,
        modelVersion: existing?.modelVersion,
        mlProbability: existing?.mlProbability,
        marketRegime: existing?.marketRegime,
      });

      if (!slOrder) {
        logEvent('WARN', 'order_manager', 'Reconciled open position lacks Stop Loss order on Binance', {
          symbol: bp.symbol,
          direction: bp.direction,
          quantity: bp.quantity,
        });
      }
    }

    // Preserve snapshots for symbols that just closed so trade_history retains metadata
    for (const [sym, oldPos] of this.openPositions.entries()) {
      if (!nextMap.has(sym)) {
        this.closedTradeSnapshots.set(sym, oldPos);
      }
    }

    this.openPositions = nextMap;

    const supabase = getSupabaseServiceClient();
    if (supabase) {
      const { data: dbOpen } = await supabase
        .from('positions')
        .select('id, symbol')
        .in('status', ['OPEN', 'PARTIAL_TP', 'CLOSING']);

      if (dbOpen) {
        for (const row of dbOpen) {
          if (!nextMap.has(row.symbol)) {
            await supabase
              .from('positions')
              .update({ status: 'CLOSED', closed_at: new Date().toISOString() })
              .eq('id', row.id);
          }
        }
      }
    }

    return Array.from(this.openPositions.values());
  }

  public async executeEntry(
    signal: SignalCandidate,
    risk: RiskEvaluation,
    spec: ContractSpec
  ): Promise<{ success: boolean; reason?: string; orderId?: number }> {
    if (!risk.approved) {
      return { success: false, reason: risk.rejectionReason ?? 'Risk rejected' };
    }
    if (this.pendingSymbols.has(signal.symbol)) {
      return { success: false, reason: 'Duplicate submission blocked' };
    }

    this.pendingSymbols.add(signal.symbol);
    const shortId = signal.id.replace(/-/g, '').slice(0, 14);
    const entryClientId = `NQS_${shortId}_ENT`;
    const entrySide = signal.direction === 'LONG' ? 'BUY' : 'SELL';
    const exitSide = signal.direction === 'LONG' ? 'SELL' : 'BUY';
    const qtyStr = formatByStep(risk.quantity, spec.stepSizeStr);

    const supabase = getSupabaseServiceClient();

    try {
      await this.restClient.setMarginType(signal.symbol, risk.marginType);
      await this.restClient.setLeverage(signal.symbol, risk.leverage);

      if (supabase) {
        await supabase.from('orders').insert({
          signal_id: signal.id,
          client_order_id: entryClientId,
          symbol: signal.symbol,
          side: entrySide,
          order_type: 'MARKET',
          purpose: 'ENTRY',
          reduce_only: false,
          orig_qty: risk.quantity,
          status: 'PENDING',
        });

        await supabase.from('ml_features').upsert(
          {
            symbol: signal.symbol,
            candle_close_time: new Date(signal.candleCloseTime).toISOString(),
            strategy: signal.strategy,
            direction: signal.direction,
            features: signal.features,
          },
          { onConflict: 'symbol,candle_close_time,strategy,direction' }
        );
      }

      let orderResp;
      try {
        orderResp = await this.restClient.placeOrder({
          symbol: signal.symbol,
          side: entrySide,
          type: 'MARKET',
          quantity: qtyStr,
          newClientOrderId: entryClientId,
        });
      } catch (err) {
        if (!(err instanceof BinanceApiError)) {
          logEvent('WARN', 'order_manager', 'Uncertain network response on entry; querying Binance by clientOrderId', {
            symbol: signal.symbol,
            clientOrderId: entryClientId,
          });
          orderResp = await this.restClient.queryOrderByClientId(signal.symbol, entryClientId);
        } else {
          throw err;
        }
      }

      const executedQty = Number(orderResp.executedQty);
      const avgPrice = Number(orderResp.avgPrice) || signal.entryPrice;

      if (supabase) {
        await supabase
          .from('orders')
          .update({
            binance_order_id: orderResp.orderId,
            executed_qty: executedQty,
            avg_fill_price: avgPrice,
            status: orderResp.status,
          })
          .eq('client_order_id', entryClientId);
      }

      if (executedQty <= 0 || (orderResp.status !== 'FILLED' && orderResp.status !== 'PARTIALLY_FILLED')) {
        return { success: false, reason: `Order status ${orderResp.status}, executedQty=${executedQty}` };
      }

      // 1. Place hard STOP_MARKET protection on Binance
      const slPrice = roundToTick(signal.stopPrice, spec.tickSizeStr, 'nearest');
      const slClientId = `NQS_${shortId}_SL`;
      try {
        const slResp = await this.restClient.placeOrder({
          symbol: signal.symbol,
          side: exitSide,
          type: 'STOP_MARKET',
          stopPrice: formatByStep(slPrice, spec.tickSizeStr),
          closePosition: true,
          workingType: 'MARK_PRICE',
          newClientOrderId: slClientId,
        });
        if (supabase) {
          await supabase.from('orders').insert({
            signal_id: signal.id,
            binance_order_id: slResp.orderId,
            client_order_id: slClientId,
            symbol: signal.symbol,
            side: exitSide,
            order_type: 'STOP_MARKET',
            purpose: 'STOP_LOSS',
            reduce_only: true,
            stop_price: slPrice,
            orig_qty: executedQty,
            status: slResp.status,
          });
        }
      } catch (slErr) {
        logEvent('FATAL', 'order_manager', 'Failed to place protective Stop Loss; closing position immediately', {
          symbol: signal.symbol,
          error: slErr instanceof Error ? slErr.message : String(slErr),
        });
        await this.emergencyCloseSymbol(
          signal.symbol,
          exitSide,
          formatByStep(floorToStep(executedQty, spec.stepSizeStr), spec.stepSizeStr)
        );
        return { success: false, reason: 'Protective Stop Loss failed; position closed for safety.' };
      }

      // 2. Place TP1 & TP2 TAKE_PROFIT_MARKET protection orders
      if (risk.tp1Quantity > 0) {
        const tp1Price = roundToTick(signal.tp1Price, spec.tickSizeStr, 'nearest');
        const tp1ClientId = `NQS_${shortId}_TP1`;
        await this.restClient
          .placeOrder({
            symbol: signal.symbol,
            side: exitSide,
            type: 'TAKE_PROFIT_MARKET',
            quantity: formatByStep(risk.tp1Quantity, spec.stepSizeStr),
            stopPrice: formatByStep(tp1Price, spec.tickSizeStr),
            reduceOnly: true,
            workingType: 'MARK_PRICE',
            newClientOrderId: tp1ClientId,
          })
          .catch((e) => {
            logEvent('WARN', 'order_manager', 'TP1 placement failed (SL remains active)', {
              symbol: signal.symbol,
              error: e instanceof Error ? e.message : String(e),
            });
          });
      }

      const tp2Qty = risk.tp1Quantity > 0 ? risk.tp2Quantity : executedQty;
      if (tp2Qty > 0) {
        const tp2Price = roundToTick(signal.tp2Price, spec.tickSizeStr, 'nearest');
        const tp2ClientId = `NQS_${shortId}_TP2`;
        await this.restClient
          .placeOrder({
            symbol: signal.symbol,
            side: exitSide,
            type: 'TAKE_PROFIT_MARKET',
            quantity: formatByStep(tp2Qty, spec.stepSizeStr),
            stopPrice: formatByStep(tp2Price, spec.tickSizeStr),
            reduceOnly: true,
            workingType: 'MARK_PRICE',
            newClientOrderId: tp2ClientId,
          })
          .catch((e) => {
            logEvent('WARN', 'order_manager', 'TP2 placement failed (SL remains active)', {
              symbol: signal.symbol,
              error: e instanceof Error ? e.message : String(e),
            });
          });
      }

      const pos: OpenPositionState = {
        symbol: signal.symbol,
        direction: signal.direction,
        positionSide: 'BOTH',
        quantity: executedQty,
        entryPrice: avgPrice,
        markPrice: avgPrice,
        liquidationPrice: risk.liquidationPrice,
        leverage: risk.leverage,
        marginType: risk.marginType,
        initialMargin: risk.initialMargin,
        unrealizedPnl: 0,
        stopLossPrice: slPrice,
        takeProfit1Price: signal.tp1Price,
        takeProfit2Price: signal.tp2Price,
        tp1Filled: false,
        openedAt: Date.now(),
        maePct: 0,
        mfePct: 0,
        strategy: signal.strategy,
        signalId: signal.id,
        modelVersion: signal.modelVersion,
        mlProbability: signal.calibratedProbability,
        marketRegime: signal.marketRegime,
      };
      this.openPositions.set(signal.symbol, pos);

      if (supabase) {
        await supabase.from('positions').insert({
          symbol: signal.symbol,
          position_side: 'BOTH',
          direction: signal.direction,
          signal_id: signal.id,
          quantity: executedQty,
          remaining_quantity: executedQty,
          entry_price: avgPrice,
          mark_price: avgPrice,
          liquidation_price: risk.liquidationPrice,
          leverage: risk.leverage,
          margin_type: risk.marginType,
          initial_margin: risk.initialMargin,
          stop_loss_price: slPrice,
          take_profit_1_price: signal.tp1Price,
          take_profit_2_price: signal.tp2Price,
          status: 'OPEN',
        });

        await supabase.from('execution_costs').insert({
          signal_id: signal.id,
          symbol: signal.symbol,
          estimated_entry_fee: risk.estimatedEntryFee,
          estimated_exit_fee: risk.estimatedExitFee,
          estimated_spread_cost: risk.bidAskSpreadCost,
          estimated_slippage_cost: risk.expectedSlippageCost + risk.marketImpactCost,
          estimated_funding_cost: risk.estimatedFundingCost,
        });
      }

      await dispatchNotification({
        eventType: 'TRADE_ENTRY',
        severity: 'INFO',
        title: `دخول صفقة ${signal.direction} — ${signal.symbol}`,
        body: `السعر: ${avgPrice} | الرافعة: ${risk.leverage}x | احتمال ML: ${
          signal.calibratedProbability !== null
            ? `${(signal.calibratedProbability * 100).toFixed(1)}%`
            : 'N/A'
        }`,
        metadata: { symbol: signal.symbol, direction: signal.direction, avgPrice, leverage: risk.leverage },
      });

      return { success: true, orderId: orderResp.orderId };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logEvent('ERROR', 'order_manager', 'Order entry failed', { symbol: signal.symbol, error: msg });
      await dispatchNotification({
        eventType: 'BINANCE_ERROR',
        severity: 'ERROR',
        title: `فشل تنفيذ أمر ${signal.symbol}`,
        body: msg,
      });
      return { success: false, reason: msg };
    } finally {
      this.pendingSymbols.delete(signal.symbol);
    }
  }

  public async closePositionMarket(
    symbol: string,
    reason: string,
    spec?: ContractSpec
  ): Promise<boolean> {
    const pos = this.openPositions.get(symbol);
    if (!pos) return false;
    const exitSide = pos.direction === 'LONG' ? 'SELL' : 'BUY';
    const closeId = `NQS_${crypto.randomBytes(6).toString('hex')}_CLS`;
    const qtyStr = spec
      ? formatByStep(floorToStep(pos.quantity, spec.stepSizeStr), spec.stepSizeStr)
      : String(pos.quantity);

    try {
      await this.restClient.cancelAllOpenOrders(symbol);
      const resp = await this.restClient.placeOrder({
        symbol,
        side: exitSide,
        type: 'MARKET',
        quantity: qtyStr,
        reduceOnly: true,
        newClientOrderId: closeId,
      });

      if (resp.status === 'FILLED' || Number(resp.executedQty) > 0) {
        logEvent('INFO', 'order_manager', 'Position closed via market order', {
          symbol,
          reason,
          avgPrice: resp.avgPrice,
        });
        await this.reconcileWithBinance();
        return true;
      }
      return false;
    } catch (err) {
      logEvent('ERROR', 'order_manager', 'Failed to close position', {
        symbol,
        reason,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  private async emergencyCloseSymbol(
    symbol: string,
    side: 'BUY' | 'SELL',
    qtyStr: string
  ): Promise<void> {
    try {
      await this.restClient.cancelAllOpenOrders(symbol);
      await this.restClient.placeOrder({
        symbol,
        side,
        type: 'MARKET',
        quantity: qtyStr,
        reduceOnly: true,
        newClientOrderId: `NQS_${crypto.randomBytes(6).toString('hex')}_EMG`,
      });
    } catch (err) {
      logEvent('FATAL', 'order_manager', 'Emergency close failed', {
        symbol,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  public async handleUserOrderUpdate(ev: UserOrderTradeUpdate, spec?: ContractSpec): Promise<void> {
    const supabase = getSupabaseServiceClient();
    if (supabase) {
      await supabase
        .from('orders')
        .update({
          binance_order_id: ev.orderId,
          executed_qty: ev.cumulativeFilledQty,
          avg_fill_price: ev.averagePrice,
          status: ev.orderStatus,
        })
        .eq('client_order_id', ev.clientOrderId);

      if (ev.executionType === 'TRADE' && ev.lastFilledQty > 0 && ev.tradeId > 0) {
        await supabase.from('fills').upsert(
          {
            binance_trade_id: ev.tradeId,
            symbol: ev.symbol,
            side: ev.side,
            price: ev.lastFilledPrice,
            qty: ev.lastFilledQty,
            quote_qty: ev.lastFilledPrice * ev.lastFilledQty,
            commission: ev.commission,
            commission_asset: ev.commissionAsset,
            realized_pnl: ev.realizedProfit,
            trade_time: new Date(ev.tradeTime).toISOString(),
          },
          { onConflict: 'symbol,binance_trade_id' }
        );
      }
    }

    if (ev.clientOrderId.endsWith('_TP1') && ev.orderStatus === 'FILLED') {
      const pos = this.openPositions.get(ev.symbol);
      if (pos && spec) {
        pos.tp1Filled = true;
        pos.quantity = Math.max(0, pos.quantity - ev.cumulativeFilledQty);
        const beOffset = pos.entryPrice * (spec.takerCommissionRate * 2.2);
        const beStop = roundToTick(
          pos.direction === 'LONG' ? pos.entryPrice + beOffset : pos.entryPrice - beOffset,
          spec.tickSizeStr,
          'nearest'
        );
        const exitSide = pos.direction === 'LONG' ? 'SELL' : 'BUY';
        try {
          // Cancel old SL and replace at Breakeven + Fees (keep TP2 or re-attach TP2 cleanly)
          await this.restClient.cancelAllOpenOrders(ev.symbol);
          await this.restClient.placeOrder({
            symbol: ev.symbol,
            side: exitSide,
            type: 'STOP_MARKET',
            stopPrice: formatByStep(beStop, spec.tickSizeStr),
            closePosition: true,
            workingType: 'MARK_PRICE',
            newClientOrderId: `NQS_${crypto.randomBytes(5).toString('hex')}_BESL`,
          });
          if (pos.takeProfit2Price && pos.quantity > 0) {
            const tp2Stop = roundToTick(pos.takeProfit2Price, spec.tickSizeStr, 'nearest');
            await this.restClient.placeOrder({
              symbol: ev.symbol,
              side: exitSide,
              type: 'TAKE_PROFIT_MARKET',
              quantity: formatByStep(floorToStep(pos.quantity, spec.stepSizeStr), spec.stepSizeStr),
              stopPrice: formatByStep(tp2Stop, spec.tickSizeStr),
              reduceOnly: true,
              workingType: 'MARK_PRICE',
              newClientOrderId: `NQS_${crypto.randomBytes(5).toString('hex')}_TP2`,
            });
          }
          pos.stopLossPrice = beStop;
          await dispatchNotification({
            eventType: 'TP_HIT',
            severity: 'SUCCESS',
            title: `تحقق الهدف الأول — ${ev.symbol}`,
            body: `تم تأمين الجزء المتبقي عند نقطة التعادل (${beStop}).`,
          });
        } catch (err) {
          logEvent('ERROR', 'order_manager', 'Failed to move SL to breakeven after TP1', {
            symbol: ev.symbol,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    if (
      ev.reduceOnly &&
      ev.orderStatus === 'FILLED' &&
      !ev.clientOrderId.endsWith('_TP1') &&
      (ev.clientOrderId.endsWith('_SL') ||
        ev.clientOrderId.endsWith('_BESL') ||
        ev.clientOrderId.endsWith('_TP2') ||
        ev.clientOrderId.endsWith('_CLS') ||
        ev.realizedProfit !== 0)
    ) {
      await this.reconcileWithBinance();
      const stillOpen = this.openPositions.has(ev.symbol);
      if (!stillOpen) {
        const snap = this.closedTradeSnapshots.get(ev.symbol);
        this.closedTradeSnapshots.delete(ev.symbol);

        const netPnl = ev.realizedProfit - ev.commission;
        const outcome = netPnl > 0 ? 'WIN' : netPnl < 0 ? 'LOSS' : 'BREAKEVEN';
        const entryPrice = snap?.entryPrice ?? ev.averagePrice;
        const exitPrice = ev.lastFilledPrice || ev.averagePrice;
        const leverage = snap?.leverage ?? 1;
        const durationSec = snap?.openedAt ? Math.max(1, Math.round((ev.tradeTime - snap.openedAt) / 1000)) : 0;
        const returnPct =
          entryPrice > 0
            ? ((snap?.direction ?? (ev.side === 'SELL' ? 'LONG' : 'SHORT')) === 'LONG'
                ? (exitPrice - entryPrice) / entryPrice
                : (entryPrice - exitPrice) / entryPrice) *
              100 *
              leverage
            : 0;
        const riskDist = snap?.stopLossPrice ? Math.abs(entryPrice - snap.stopLossPrice) : entryPrice * 0.005;
        const rMultiple =
          riskDist > 0
            ? ((snap?.direction ?? 'LONG') === 'LONG' ? exitPrice - entryPrice : entryPrice - exitPrice) / riskDist
            : 0;

        if (supabase) {
          const { data: tradeRow } = await supabase
            .from('trade_history')
            .insert({
              signal_id: snap?.signalId ?? null,
              symbol: ev.symbol,
              strategy: snap?.strategy ?? 'LIQUIDITY_HARVEST',
              direction: snap?.direction ?? (ev.side === 'SELL' ? 'LONG' : 'SHORT'),
              leverage,
              entry_price: entryPrice,
              exit_price: exitPrice,
              quantity: ev.cumulativeFilledQty,
              gross_pnl: ev.realizedProfit,
              total_commission: ev.commission,
              net_pnl: netPnl,
              return_pct: Number(returnPct.toFixed(4)),
              r_multiple: Number(rMultiple.toFixed(4)),
              mae_pct: Number((snap?.maePct ?? 0).toFixed(4)),
              mfe_pct: Number((snap?.mfePct ?? 0).toFixed(4)),
              duration_seconds: durationSec,
              exit_reason: ev.clientOrderId.includes('_SL')
                ? 'STOP_LOSS'
                : ev.clientOrderId.includes('_TP2')
                  ? 'TAKE_PROFIT_2'
                  : 'EXIT_FILL',
              market_regime: snap?.marketRegime ?? null,
              ml_predicted_prob: snap?.mlProbability ?? null,
              model_version: snap?.modelVersion ?? null,
              outcome,
              opened_at: snap?.openedAt ? new Date(snap.openedAt).toISOString() : new Date(ev.tradeTime).toISOString(),
              closed_at: new Date(ev.tradeTime).toISOString(),
            })
            .select('id')
            .single();

          if (snap?.signalId && tradeRow?.id) {
            await supabase
              .from('execution_costs')
              .update({
                trade_id: tradeRow.id,
                actual_total_commission: ev.commission,
              })
              .eq('signal_id', snap.signalId);

            // Continuous Learning Feedback: label ml_features row with actual realized outcome
            await supabase
              .from('ml_features')
              .update({
                label: netPnl > 0 ? 1 : 0,
                realized_r: Number(rMultiple.toFixed(4)),
              })
              .eq('symbol', ev.symbol)
              .is('label', null);
          }
        }

        await dispatchNotification({
          eventType: netPnl >= 0 ? 'TRADE_EXIT' : 'SL_HIT',
          severity: netPnl >= 0 ? 'SUCCESS' : 'WARNING',
          title: `إغلاق صفقة ${ev.symbol}`,
          body: `صافي النتيجة: ${netPnl >= 0 ? '+' : ''}${netPnl.toFixed(4)} USDT`,
        });
      }
    }
  }
}
