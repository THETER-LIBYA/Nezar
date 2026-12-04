import crypto from 'node:crypto';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { floorToStep, formatByStep, getContractMultiplier, roundToTick } from '../binance/filters';
import { BinanceApiError } from '../binance/rest-client';
import type { UserOrderTradeUpdate } from '../binance/ws-manager';
import type { ExchangeRestClient } from '../exchange/types';
import { dispatchNotification } from '../notifications/push-service';
import { ExecutionCostCalibrator } from '../risk/risk-engine';
import type {
  ContractSpec,
  ExchangeId,
  OpenPositionState,
  PositionIntelligenceEvaluation,
  RiskEvaluation,
  SignalCandidate,
} from '../types';
import { logEvent } from '../utils/logger';

function isExchangeApiRejection(err: unknown): boolean {
  if (err instanceof BinanceApiError) return true;
  if (err instanceof Error && err.name === 'MexcApiError') return true;
  return false;
}

export class OrderExecutionManager {
  private pendingSymbols = new Set<string>();
  private exitOrderInFlight = new Set<string>();
  private openPositions = new Map<string, OpenPositionState>();
  private closedTradeSnapshots = new Map<string, OpenPositionState>();
  private readonly costCalibrator = new ExecutionCostCalibrator();
  private reconciling = false;
  public readonly exchangeId: ExchangeId;

  constructor(private readonly restClient: ExchangeRestClient, exchangeId?: ExchangeId) {
    this.exchangeId = exchangeId ?? restClient.exchangeId ?? 'binance';
  }

  public isReconciling(): boolean {
    return this.reconciling;
  }

  public getExpectedSlippageBps(symbol: string): number {
    return this.costCalibrator.getExpectedSlippageBps(symbol);
  }

  public getOpenPositions(): OpenPositionState[] {
    return Array.from(this.openPositions.values());
  }

  public getPosition(symbol: string): OpenPositionState | undefined {
    return this.openPositions.get(symbol);
  }

  public hasActiveOrderOrPending(symbol: string): boolean {
    return this.pendingSymbols.has(symbol) || this.exitOrderInFlight.has(symbol);
  }

  private recordTradeFill(
    pos: OpenPositionState,
    fill: { tradeId: number; commission: number; realizedPnl: number }
  ): boolean {
    if (!pos.processedTradeIds) {
      pos.processedTradeIds = [];
    }
    if (fill.tradeId > 0) {
      if (pos.processedTradeIds.includes(fill.tradeId)) {
        return false;
      }
      pos.processedTradeIds.push(fill.tradeId);
    }
    pos.totalCommissionPaid = (pos.totalCommissionPaid ?? 0) + (Number.isFinite(fill.commission) ? fill.commission : 0);
    pos.realizedPnlAccumulated =
      (pos.realizedPnlAccumulated ?? 0) + (Number.isFinite(fill.realizedPnl) ? fill.realizedPnl : 0);
    return true;
  }

  public updateMarkPrice(symbol: string, markPrice: number): void {
    const pos = this.openPositions.get(symbol);
    if (!pos || pos.entryPrice <= 0) return;
    const contractMult = pos.contractSize && pos.contractSize > 0 ? pos.contractSize : 1;
    pos.markPrice = markPrice;
    pos.unrealizedPnl =
      pos.direction === 'LONG'
        ? (markPrice - pos.entryPrice) * pos.quantity * contractMult
        : (pos.entryPrice - markPrice) * pos.quantity * contractMult;

    const excursionPct =
      pos.direction === 'LONG'
        ? ((markPrice - pos.entryPrice) / pos.entryPrice) * 100
        : ((pos.entryPrice - markPrice) / pos.entryPrice) * 100;

    pos.mfePct = Math.max(pos.mfePct ?? 0, excursionPct);
    pos.maePct = Math.min(pos.maePct ?? 0, excursionPct);
  }

  public async persistPositionIntelligence(evalRes: PositionIntelligenceEvaluation): Promise<void> {
    const pos = this.openPositions.get(evalRes.symbol);
    if (!pos) return;
    pos.peakGrossPnl = evalRes.peakGrossPnl;
    pos.peakNetPnl = evalRes.peakNetPnl;
    pos.trailingFloorNetPnl = evalRes.trailingFloorNetPnl;
    pos.lastIntelAt = evalRes.evaluatedAt;
    pos.lastIntelEval = evalRes;

    const supabase = getSupabaseServiceClient();
    if (!supabase) return;
    await supabase
      .from('positions')
      .update({
        mark_price: evalRes.markPrice,
        unrealized_pnl: evalRes.grossUnrealizedPnl,
        peak_gross_pnl: evalRes.peakGrossPnl,
        peak_net_pnl: evalRes.peakNetPnl,
        trailing_floor_net_pnl: evalRes.trailingFloorNetPnl,
        reversal_probability: evalRes.reversalProbability,
        reversal_risk_level: evalRes.riskLevel,
      })
      .eq('exchange_id', this.exchangeId)
      .eq('symbol', evalRes.symbol)
      .in('status', ['OPEN', 'PARTIAL_TP']);
  }

  public async reconcileWithExchange(specs?: Map<string, ContractSpec>): Promise<OpenPositionState[]> {
    return this.reconcileWithBinance(specs);
  }

  public async reconcileWithBinance(specs?: Map<string, ContractSpec>): Promise<OpenPositionState[]> {
    if (!this.restClient.hasCredentials()) return [];
    this.reconciling = true;
    try {
      const [binancePositions, openOrders] = await Promise.all([
        this.restClient.getPositionRisk(),
        this.restClient.getOpenOrders(),
      ]);

      const supabase = getSupabaseServiceClient();
      const dbMetaBySymbol = new Map<string, Partial<OpenPositionState>>();

      if (supabase && binancePositions.some((bp) => !this.openPositions.has(bp.symbol))) {
        let { data: dbOpenRows, error: dbOpenErr } = await supabase
          .from('positions')
          .select(
            'exchange_id, symbol, signal_id, quantity, remaining_quantity, contract_size, entry_price, stop_loss_price, take_profit_1_price, take_profit_2_price, tp1_filled, peak_gross_pnl, peak_net_pnl, trailing_floor_net_pnl, opened_at'
          )
          .eq('exchange_id', this.exchangeId)
          .in('status', ['OPEN', 'PARTIAL_TP', 'CLOSING']);

        if (this.exchangeId === 'binance' && (dbOpenErr || !dbOpenRows || dbOpenRows.length === 0)) {
          const legacyOpen = await supabase
            .from('positions')
            .select(
              'symbol, signal_id, quantity, remaining_quantity, entry_price, stop_loss_price, take_profit_1_price, take_profit_2_price, tp1_filled, peak_gross_pnl, peak_net_pnl, trailing_floor_net_pnl, opened_at'
            )
            .in('status', ['OPEN', 'PARTIAL_TP', 'CLOSING']);
          dbOpenErr = legacyOpen.error;
          dbOpenRows = (legacyOpen.data ?? []).filter(
            (r: Record<string, unknown>) => !r.exchange_id || r.exchange_id === 'binance'
          ) as typeof dbOpenRows;
        }

        if (!dbOpenErr && dbOpenRows) {
          for (const row of dbOpenRows) {
            const sym = String(row.symbol);
            const meta: Partial<OpenPositionState> = {
              signalId: row.signal_id ?? undefined,
              contractSize: row.contract_size ? Number(row.contract_size) : undefined,
              initialQuantity: Number(row.quantity) || undefined,
              stopLossPrice: row.stop_loss_price ? Number(row.stop_loss_price) : undefined,
              takeProfit1Price: row.take_profit_1_price ? Number(row.take_profit_1_price) : undefined,
              takeProfit2Price: row.take_profit_2_price ? Number(row.take_profit_2_price) : undefined,
              tp1Filled: Boolean(row.tp1_filled),
              peakGrossPnl: Number(row.peak_gross_pnl ?? 0),
              peakNetPnl: Number(row.peak_net_pnl ?? 0),
              trailingFloorNetPnl:
                row.trailing_floor_net_pnl !== null && row.trailing_floor_net_pnl !== undefined
                  ? Number(row.trailing_floor_net_pnl)
                  : null,
              openedAt: row.opened_at ? new Date(row.opened_at).getTime() : undefined,
            };

            if (row.signal_id) {
              const { data: sigRow } = await supabase
                .from('signals')
                .select('strategy, model_version, calibrated_probability, market_regime, candle_close_time')
                .eq('id', row.signal_id)
                .maybeSingle();
              if (sigRow) {
                meta.strategy = sigRow.strategy;
                meta.modelVersion = sigRow.model_version ?? undefined;
                meta.mlProbability =
                  sigRow.calibrated_probability !== null ? Number(sigRow.calibrated_probability) : undefined;
                meta.marketRegime = sigRow.market_regime ?? undefined;
                meta.signalCandleCloseTime = sigRow.candle_close_time
                  ? new Date(sigRow.candle_close_time).getTime()
                  : undefined;
              }
            }

            if (row.opened_at) {
              let { data: fillsRows, error: fillsErr } = await supabase
                .from('fills')
                .select('binance_trade_id, commission, realized_pnl')
                .eq('exchange_id', this.exchangeId)
                .eq('symbol', sym)
                .gte('trade_time', new Date(new Date(row.opened_at).getTime() - 5000).toISOString());

              if (this.exchangeId === 'binance' && (fillsErr || !fillsRows || fillsRows.length === 0)) {
                const legacyFills = await supabase
                  .from('fills')
                  .select('binance_trade_id, commission, realized_pnl')
                  .eq('symbol', sym)
                  .gte('trade_time', new Date(new Date(row.opened_at).getTime() - 5000).toISOString());
                fillsErr = legacyFills.error;
                fillsRows = legacyFills.data;
              }
              if (!fillsErr && fillsRows && fillsRows.length > 0) {
                const ids: number[] = [];
                let commSum = 0;
                let pnlSum = 0;
                for (const f of fillsRows) {
                  const tid = Number(f.binance_trade_id);
                  if (tid > 0 && !ids.includes(tid)) {
                    ids.push(tid);
                    commSum += Number(f.commission ?? 0);
                    pnlSum += Number(f.realized_pnl ?? 0);
                  }
                }
                meta.processedTradeIds = ids;
                meta.totalCommissionPaid = commSum;
                meta.realizedPnlAccumulated = pnlSum;
              }
            }

            dbMetaBySymbol.set(sym, meta);
          }
        }
      }

      const nextMap = new Map<string, OpenPositionState>();
      for (const bp of binancePositions) {
        const slOrder = openOrders.find(
          (o) => o.symbol === bp.symbol && o.type.includes('STOP') && o.reduceOnly
        );
        const tpOrder = openOrders.find(
          (o) => o.symbol === bp.symbol && o.type.includes('TAKE_PROFIT') && o.reduceOnly
        );

        const existing = this.openPositions.get(bp.symbol);
        const hydrated = dbMetaBySymbol.get(bp.symbol);
        const spec = specs?.get(bp.symbol);

        const mergedPos: OpenPositionState = {
          ...bp,
          exchangeId: this.exchangeId,
          contractSize: bp.contractSize ?? existing?.contractSize ?? hydrated?.contractSize ?? getContractMultiplier(spec),
          initialQuantity: existing?.initialQuantity ?? hydrated?.initialQuantity ?? bp.quantity,
          stopLossPrice: slOrder?.stopPrice ?? existing?.stopLossPrice ?? hydrated?.stopLossPrice,
          takeProfit1Price: existing?.takeProfit1Price ?? hydrated?.takeProfit1Price,
          takeProfit2Price: tpOrder?.stopPrice ?? existing?.takeProfit2Price ?? hydrated?.takeProfit2Price,
          tp1Filled: existing?.tp1Filled ?? hydrated?.tp1Filled ?? false,
          openedAt: existing?.openedAt ?? hydrated?.openedAt ?? Date.now(),
          maePct: existing?.maePct ?? 0,
          mfePct: existing?.mfePct ?? 0,
          peakGrossPnl: existing?.peakGrossPnl ?? hydrated?.peakGrossPnl ?? Math.max(0, bp.unrealizedPnl),
          peakNetPnl: existing?.peakNetPnl ?? hydrated?.peakNetPnl ?? Math.max(0, bp.unrealizedPnl),
          trailingFloorNetPnl: existing?.trailingFloorNetPnl ?? hydrated?.trailingFloorNetPnl ?? null,
          entryCommissionPaid: existing?.entryCommissionPaid,
          totalCommissionPaid: existing?.totalCommissionPaid ?? hydrated?.totalCommissionPaid ?? 0,
          realizedPnlAccumulated: existing?.realizedPnlAccumulated ?? hydrated?.realizedPnlAccumulated ?? 0,
          fundingFeesPaid: existing?.fundingFeesPaid ?? 0,
          partialExitCount: existing?.partialExitCount ?? 0,
          adaptivePartialTriggered: existing?.adaptivePartialTriggered ?? false,
          processedTradeIds: existing?.processedTradeIds ?? hydrated?.processedTradeIds ?? [],
          entrySpreadCostEst: existing?.entrySpreadCostEst,
          entrySlippageBps: existing?.entrySlippageBps,
          lastIntelAt: existing?.lastIntelAt,
          lastIntelEval: existing?.lastIntelEval,
          strategy: existing?.strategy ?? hydrated?.strategy,
          signalId: existing?.signalId ?? hydrated?.signalId,
          signalCandleCloseTime: existing?.signalCandleCloseTime ?? hydrated?.signalCandleCloseTime,
          modelVersion: existing?.modelVersion ?? hydrated?.modelVersion,
          mlProbability: existing?.mlProbability ?? hydrated?.mlProbability,
          marketRegime: existing?.marketRegime ?? hydrated?.marketRegime,
        };

        if (!slOrder) {
          logEvent('WARN', 'order_manager', 'Reconciled open position lacks Stop Loss order on Binance; restoring protection', {
            symbol: bp.symbol,
            direction: bp.direction,
            quantity: bp.quantity,
          });

          const tickStr = spec?.tickSizeStr ?? (bp.entryPrice >= 1000 ? '0.1' : bp.entryPrice >= 10 ? '0.01' : '0.0001');
          const stepStr = spec
            ? String(spec.marketStepSize > 0 ? spec.marketStepSize : spec.stepSizeStr)
            : '0.001';
          const exitSide = bp.direction === 'LONG' ? 'SELL' : 'BUY';
          const refPx = bp.markPrice > 0 ? bp.markPrice : bp.entryPrice;
          const rawCandidate =
            mergedPos.stopLossPrice &&
            ((bp.direction === 'LONG' && mergedPos.stopLossPrice < refPx) ||
              (bp.direction === 'SHORT' && mergedPos.stopLossPrice > refPx))
              ? mergedPos.stopLossPrice
              : bp.direction === 'LONG'
                ? refPx * 0.99
                : refPx * 1.01;
          const restoredSl = roundToTick(rawCandidate, tickStr, 'nearest');
          const slClientId = `NQS_${crypto.randomBytes(5).toString('hex')}_SLR`;

          try {
                const slResp = await this.restClient.placeOrder({
              symbol: bp.symbol,
              side: exitSide,
              type: 'STOP_MARKET',
              quantity: formatByStep(floorToStep(bp.quantity, stepStr), stepStr),
              stopPrice: formatByStep(restoredSl, tickStr),
              closePosition: true,
              workingType: 'MARK_PRICE',
              newClientOrderId: slClientId,
              direction: bp.direction,
              positionSide: bp.positionSide,
              marginType: bp.marginType,
              leverage: bp.leverage,
              contractSize: mergedPos.contractSize,
            });
            mergedPos.stopLossPrice = restoredSl;
            if (supabase) {
              await supabase.from('orders').insert({
                exchange_id: this.exchangeId,
                signal_id: mergedPos.signalId ?? null,
                binance_order_id: slResp.orderId,
                client_order_id: slClientId,
                symbol: bp.symbol,
                side: exitSide,
                order_type: 'STOP_MARKET',
                purpose: 'STOP_LOSS',
                reduce_only: true,
                stop_price: restoredSl,
                orig_qty: bp.quantity,
                status: slResp.status,
              });
            }
          } catch (restoreErr) {
            logEvent('FATAL', 'order_manager', 'Failed to restore missing Stop Loss on exchange; executing emergency close', {
              exchangeId: this.exchangeId,
              symbol: bp.symbol,
              error: restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
            });
            const closedEmergency = await this._emergencyCloseSymbolInternal(
              bp.symbol,
              exitSide,
              formatByStep(floorToStep(bp.quantity, stepStr), stepStr),
              spec,
              bp.direction,
              bp.positionSide,
              bp.marginType,
              bp.leverage
            );
            if (closedEmergency) {
              this.closedTradeSnapshots.set(bp.symbol, mergedPos);
              continue;
            }
          }
        }

        nextMap.set(bp.symbol, mergedPos);
      }

      // Preserve snapshots for symbols that just closed so trade_history retains metadata
      for (const [sym, oldPos] of this.openPositions.entries()) {
        if (!nextMap.has(sym)) {
          this.closedTradeSnapshots.set(sym, oldPos);
        }
      }
      if (this.closedTradeSnapshots.size > 50) {
        const oldestKey = this.closedTradeSnapshots.keys().next().value;
        if (oldestKey) this.closedTradeSnapshots.delete(oldestKey);
      }

      this.openPositions = nextMap;

      if (supabase) {
        const { data: dbOpen } = await supabase
          .from('positions')
          .select('id, symbol, remaining_quantity')
          .eq('exchange_id', this.exchangeId)
          .in('status', ['OPEN', 'PARTIAL_TP', 'CLOSING']);

        if (dbOpen) {
          for (const row of dbOpen) {
            const live = nextMap.get(row.symbol);
            if (!live) {
              await supabase
                .from('positions')
                .update({ status: 'CLOSED', remaining_quantity: 0, closed_at: new Date().toISOString() })
                .eq('id', row.id);
            } else if (Math.abs(Number(row.remaining_quantity) - live.quantity) > 1e-9) {
              await supabase
                .from('positions')
                .update({
                  remaining_quantity: live.quantity,
                  mark_price: live.markPrice,
                  stop_loss_price: live.stopLossPrice ?? null,
                })
                .eq('id', row.id);
            }
          }
        }
      }

      return Array.from(this.openPositions.values());
    } finally {
      this.reconciling = false;
    }
  }

  public async executeEntry(
    signal: SignalCandidate,
    risk: RiskEvaluation,
    spec: ContractSpec
  ): Promise<{ success: boolean; reason?: string; orderId?: number }> {
    if (!risk.approved) {
      return { success: false, reason: risk.rejectionReason ?? 'Risk rejected' };
    }
    if (this.pendingSymbols.has(signal.symbol) || this.exitOrderInFlight.has(signal.symbol)) {
      return { success: false, reason: 'Duplicate submission blocked' };
    }

    this.pendingSymbols.add(signal.symbol);
    const shortId = signal.id.replace(/-/g, '').slice(0, 14);
    const entryClientId = `NQS_${shortId}_ENT`;
    const entrySide = signal.direction === 'LONG' ? 'BUY' : 'SELL';
    const exitSide = signal.direction === 'LONG' ? 'SELL' : 'BUY';
    const qtyStr = formatByStep(risk.quantity, spec.stepSizeStr);
    const contractMult = getContractMultiplier(spec);
    const posSide: 'LONG' | 'SHORT' | 'BOTH' =
      this.restClient.getCapabilities?.()?.positionMode === 'HEDGE' ? signal.direction : 'BOTH';

    const supabase = getSupabaseServiceClient();

    try {
      await this.restClient.setMarginType(signal.symbol, risk.marginType);
      await this.restClient.setLeverage(signal.symbol, risk.leverage, spec, signal.direction, risk.marginType);

      if (supabase) {
        await supabase.from('orders').insert({
          exchange_id: this.exchangeId,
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
            exchange_id: this.exchangeId,
            signal_id: signal.id,
            symbol: signal.symbol,
            candle_close_time: new Date(signal.candleCloseTime).toISOString(),
            strategy: signal.strategy,
            direction: signal.direction,
            features: signal.features,
          },
          { onConflict: 'exchange_id,symbol,candle_close_time,strategy,direction' }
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
          direction: signal.direction,
          positionSide: posSide,
          marginType: risk.marginType,
          leverage: risk.leverage,
          contractSize: contractMult,
        });
      } catch (err) {
        if (!isExchangeApiRejection(err)) {
          logEvent('WARN', 'order_manager', 'Uncertain network response on entry; querying exchange by clientOrderId', {
            exchangeId: this.exchangeId,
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
          .eq('exchange_id', this.exchangeId)
          .eq('client_order_id', entryClientId);
      }

      if (executedQty <= 0 || (orderResp.status !== 'FILLED' && orderResp.status !== 'PARTIALLY_FILLED')) {
        return { success: false, reason: `Order status ${orderResp.status}, executedQty=${executedQty}` };
      }

      const entrySlippageBps = this.costCalibrator.recordSlippage(signal.symbol, signal.entryPrice, avgPrice);

      // Recalculate TP1 / TP2 quantities strictly from actual executedQty if partially filled
      let actualTp1Qty = risk.tp1Quantity;
      let actualTp2Qty = risk.tp2Quantity;
      if (Math.abs(executedQty - risk.quantity) > 1e-9) {
        const stepStr = String(spec.marketStepSize > 0 ? spec.marketStepSize : spec.stepSizeStr);
        const halfQty = floorToStep(executedQty * 0.5, stepStr);
        const remQty = floorToStep(executedQty - halfQty, stepStr);
        const canSplitActual =
          halfQty >= spec.minQty &&
          remQty >= spec.minQty &&
          halfQty * contractMult * avgPrice >= spec.minNotional &&
          remQty * contractMult * avgPrice >= spec.minNotional;
        actualTp1Qty = canSplitActual ? halfQty : 0;
        actualTp2Qty = canSplitActual ? remQty : floorToStep(executedQty, stepStr);
      }

      // 1. Place hard STOP_MARKET protection on exchange
      const slPrice = roundToTick(signal.stopPrice, spec.tickSizeStr, 'nearest');
      const slClientId = `NQS_${shortId}_SL`;
      try {
        const slResp = await this.restClient.placeOrder({
          symbol: signal.symbol,
          side: exitSide,
          type: 'STOP_MARKET',
          quantity: formatByStep(floorToStep(executedQty, spec.stepSizeStr), spec.stepSizeStr),
          stopPrice: formatByStep(slPrice, spec.tickSizeStr),
          closePosition: true,
          workingType: 'MARK_PRICE',
          newClientOrderId: slClientId,
          direction: signal.direction,
          positionSide: posSide,
          marginType: risk.marginType,
          leverage: risk.leverage,
          contractSize: contractMult,
        });
        if (supabase) {
          await supabase.from('orders').insert({
            exchange_id: this.exchangeId,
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
          exchangeId: this.exchangeId,
          symbol: signal.symbol,
          error: slErr instanceof Error ? slErr.message : String(slErr),
        });
        await this._emergencyCloseSymbolInternal(
          signal.symbol,
          exitSide,
          formatByStep(floorToStep(executedQty, spec.stepSizeStr), spec.stepSizeStr),
          spec,
          signal.direction,
          posSide,
          risk.marginType,
          risk.leverage
        );
        return { success: false, reason: 'Protective Stop Loss failed; position closed for safety.' };
      }

      // 2. Place TP1 & TP2 TAKE_PROFIT_MARKET protection orders matched strictly to actual executedQty
      if (actualTp1Qty > 0) {
        const tp1Price = roundToTick(signal.tp1Price, spec.tickSizeStr, 'nearest');
        const tp1ClientId = `NQS_${shortId}_TP1`;
        try {
          const tp1Resp = await this.restClient.placeOrder({
            symbol: signal.symbol,
            side: exitSide,
            type: 'TAKE_PROFIT_MARKET',
            quantity: formatByStep(actualTp1Qty, spec.stepSizeStr),
            stopPrice: formatByStep(tp1Price, spec.tickSizeStr),
            reduceOnly: true,
            workingType: 'MARK_PRICE',
            newClientOrderId: tp1ClientId,
            direction: signal.direction,
            positionSide: posSide,
            marginType: risk.marginType,
            leverage: risk.leverage,
            contractSize: contractMult,
          });
          if (supabase) {
            await supabase.from('orders').insert({
              exchange_id: this.exchangeId,
              signal_id: signal.id,
              binance_order_id: tp1Resp.orderId,
              client_order_id: tp1ClientId,
              symbol: signal.symbol,
              side: exitSide,
              order_type: 'TAKE_PROFIT_MARKET',
              purpose: 'TAKE_PROFIT_1',
              reduce_only: true,
              stop_price: tp1Price,
              orig_qty: actualTp1Qty,
              status: tp1Resp.status,
            });
          }
        } catch (e) {
          logEvent('WARN', 'order_manager', 'TP1 placement failed (SL remains active)', {
            exchangeId: this.exchangeId,
            symbol: signal.symbol,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }

      const tp2Qty = actualTp1Qty > 0 ? actualTp2Qty : executedQty;
      if (tp2Qty > 0) {
        const tp2Price = roundToTick(signal.tp2Price, spec.tickSizeStr, 'nearest');
        const tp2ClientId = `NQS_${shortId}_TP2`;
        try {
          const tp2Resp = await this.restClient.placeOrder({
            symbol: signal.symbol,
            side: exitSide,
            type: 'TAKE_PROFIT_MARKET',
            quantity: formatByStep(tp2Qty, spec.stepSizeStr),
            stopPrice: formatByStep(tp2Price, spec.tickSizeStr),
            reduceOnly: true,
            workingType: 'MARK_PRICE',
            newClientOrderId: tp2ClientId,
            direction: signal.direction,
            positionSide: posSide,
            marginType: risk.marginType,
            leverage: risk.leverage,
            contractSize: contractMult,
          });
          if (supabase) {
            await supabase.from('orders').insert({
              exchange_id: this.exchangeId,
              signal_id: signal.id,
              binance_order_id: tp2Resp.orderId,
              client_order_id: tp2ClientId,
              symbol: signal.symbol,
              side: exitSide,
              order_type: 'TAKE_PROFIT_MARKET',
              purpose: 'TAKE_PROFIT_2',
              reduce_only: true,
              stop_price: tp2Price,
              orig_qty: tp2Qty,
              status: tp2Resp.status,
            });
          }
        } catch (e) {
          logEvent('WARN', 'order_manager', 'TP2 placement failed (SL remains active)', {
            exchangeId: this.exchangeId,
            symbol: signal.symbol,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }

      const actualNotional = executedQty * contractMult * avgPrice;
      const entryCommissionEst = actualNotional * spec.takerCommissionRate;
      const entrySpreadHalfEst = risk.bidAskSpreadCost * 0.5 * (risk.quantity > 0 ? executedQty / risk.quantity : 1);

      const pos: OpenPositionState = {
        exchangeId: this.exchangeId,
        symbol: signal.symbol,
        direction: signal.direction,
        positionSide: posSide,
        contractSize: contractMult,
        quantity: executedQty,
        initialQuantity: executedQty,
        entryPrice: avgPrice,
        markPrice: avgPrice,
        liquidationPrice: risk.liquidationPrice,
        leverage: risk.leverage,
        marginType: risk.marginType,
        initialMargin: risk.leverage > 0 ? actualNotional / risk.leverage : risk.initialMargin,
        unrealizedPnl: 0,
        stopLossPrice: slPrice,
        takeProfit1Price: signal.tp1Price,
        takeProfit2Price: signal.tp2Price,
        tp1Filled: false,
        openedAt: Date.now(),
        maePct: 0,
        mfePct: 0,
        peakGrossPnl: 0,
        peakNetPnl: 0,
        trailingFloorNetPnl: null,
        entryCommissionPaid: entryCommissionEst,
        totalCommissionPaid: 0,
        realizedPnlAccumulated: 0,
        fundingFeesPaid: 0,
        partialExitCount: 0,
        adaptivePartialTriggered: false,
        processedTradeIds: [],
        entrySpreadCostEst: entrySpreadHalfEst,
        entrySlippageBps,
        strategy: signal.strategy,
        signalId: signal.id,
        signalCandleCloseTime: signal.candleCloseTime,
        modelVersion: signal.modelVersion,
        mlProbability: signal.calibratedProbability,
        marketRegime: signal.marketRegime,
      };
      this.openPositions.set(signal.symbol, pos);

      if (supabase) {
        await supabase.from('positions').insert({
          exchange_id: this.exchangeId,
          symbol: signal.symbol,
          position_side: posSide,
          direction: signal.direction,
          signal_id: signal.id,
          contract_size: contractMult,
          quantity: executedQty,
          remaining_quantity: executedQty,
          entry_price: avgPrice,
          mark_price: avgPrice,
          liquidation_price: risk.liquidationPrice,
          leverage: risk.leverage,
          margin_type: risk.marginType,
          initial_margin: pos.initialMargin,
          stop_loss_price: slPrice,
          take_profit_1_price: signal.tp1Price,
          take_profit_2_price: signal.tp2Price,
          status: 'OPEN',
        });

        await supabase.from('execution_costs').insert({
          exchange_id: this.exchangeId,
          signal_id: signal.id,
          symbol: signal.symbol,
          estimated_entry_fee: risk.estimatedEntryFee,
          estimated_exit_fee: risk.estimatedExitFee,
          estimated_spread_cost: risk.bidAskSpreadCost,
          estimated_slippage_cost: risk.expectedSlippageCost + risk.marketImpactCost,
          estimated_funding_cost: risk.estimatedFundingCost,
          actual_slippage_bps: entrySlippageBps,
        });
      }

      await dispatchNotification({
        exchangeId: this.exchangeId,
        eventType: 'TRADE_ENTRY',
        severity: 'INFO',
        title: `[${this.exchangeId.toUpperCase()}] دخول صفقة ${signal.direction} — ${signal.symbol}`,
        body: `السعر: ${avgPrice} | الرافعة: ${risk.leverage}x | احتمال ML: ${
          signal.calibratedProbability !== null
            ? `${(signal.calibratedProbability * 100).toFixed(1)}%`
            : 'N/A'
        }`,
        metadata: { exchangeId: this.exchangeId, symbol: signal.symbol, direction: signal.direction, avgPrice, leverage: risk.leverage },
      });

      return { success: true, orderId: orderResp.orderId };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logEvent('ERROR', 'order_manager', 'Order entry failed', { exchangeId: this.exchangeId, symbol: signal.symbol, error: msg });
      await dispatchNotification({
        exchangeId: this.exchangeId,
        eventType: 'BINANCE_ERROR',
        severity: 'ERROR',
        title: `[${this.exchangeId.toUpperCase()}] فشل تنفيذ أمر ${signal.symbol}`,
        body: msg,
        metadata: { exchangeId: this.exchangeId, symbol: signal.symbol },
      });
      return { success: false, reason: msg };
    } finally {
      this.pendingSymbols.delete(signal.symbol);
    }
  }

  /**
   * Zero-Gap Stop Loss Update with atomic exitOrderInFlight lock:
   * 1. Attempts to place new STOP_MARKET BEFORE canceling old SL so position is NEVER exposed without protection.
   * 2. If Binance rejects duplicate closePosition (-4130), cancels ONLY open STOP orders, immediately places new SL,
   *    and if placement still fails -> executes immediate emergency market close!
   */
  public async updateStopLossOrder(
    symbol: string,
    newStopPrice: number,
    spec: ContractSpec
  ): Promise<boolean> {
    const pos = this.openPositions.get(symbol);
    if (!pos || this.exitOrderInFlight.has(symbol)) return false;

    const roundedSl = roundToTick(newStopPrice, spec.tickSizeStr, 'nearest');
    if (pos.direction === 'LONG' && (roundedSl >= pos.markPrice || (pos.stopLossPrice && roundedSl <= pos.stopLossPrice))) {
      return false;
    }
    if (pos.direction === 'SHORT' && (roundedSl <= pos.markPrice || (pos.stopLossPrice && roundedSl >= pos.stopLossPrice))) {
      return false;
    }

    this.exitOrderInFlight.add(symbol);
    const exitSide = pos.direction === 'LONG' ? 'SELL' : 'BUY';
    const newSlClientId = `NQS_${crypto.randomBytes(5).toString('hex')}_SLU`;
    const supabase = getSupabaseServiceClient();

    try {
      const openOrders = await this.restClient.getOpenOrders(symbol).catch(() => []);
      const oldSlOrders = openOrders.filter((o) => o.type.includes('STOP') && o.reduceOnly);

      try {
        const slResp = await this.restClient.placeOrder({
          symbol,
          side: exitSide,
          type: 'STOP_MARKET',
          quantity: formatByStep(floorToStep(pos.quantity, spec.stepSizeStr), spec.stepSizeStr),
          stopPrice: formatByStep(roundedSl, spec.tickSizeStr),
          closePosition: true,
          workingType: 'MARK_PRICE',
          newClientOrderId: newSlClientId,
          direction: pos.direction,
          positionSide: pos.positionSide,
          marginType: pos.marginType,
          leverage: pos.leverage,
          contractSize: pos.contractSize,
        });

        for (const old of oldSlOrders) {
          await this.restClient.cancelOrder(symbol, old.clientOrderId).catch(() => undefined);
        }

        pos.stopLossPrice = roundedSl;
        if (supabase) {
          await supabase.from('orders').insert({
            exchange_id: this.exchangeId,
            signal_id: pos.signalId ?? null,
            binance_order_id: slResp.orderId,
            client_order_id: newSlClientId,
            symbol,
            side: exitSide,
            order_type: 'STOP_MARKET',
            purpose: 'STOP_LOSS',
            reduce_only: true,
            stop_price: roundedSl,
            orig_qty: pos.quantity,
            status: slResp.status,
          });
          await supabase
            .from('positions')
            .update({ stop_loss_price: roundedSl })
            .eq('exchange_id', this.exchangeId)
            .eq('symbol', symbol)
            .in('status', ['OPEN', 'PARTIAL_TP']);
        }
        return true;
      } catch (firstErr) {
        logEvent('WARN', 'order_manager', 'New SL placement alongside existing SL rejected; falling back to replace-with-guard', {
          exchangeId: this.exchangeId,
          symbol,
          error: firstErr instanceof Error ? firstErr.message : String(firstErr),
        });

        for (const old of oldSlOrders) {
          await this.restClient.cancelOrder(symbol, old.clientOrderId).catch(() => undefined);
        }

        try {
          const retryId = `NQS_${crypto.randomBytes(5).toString('hex')}_SLR`;
          const slResp = await this.restClient.placeOrder({
            symbol,
            side: exitSide,
            type: 'STOP_MARKET',
            quantity: formatByStep(floorToStep(pos.quantity, spec.stepSizeStr), spec.stepSizeStr),
            stopPrice: formatByStep(roundedSl, spec.tickSizeStr),
            closePosition: true,
            workingType: 'MARK_PRICE',
            newClientOrderId: retryId,
            direction: pos.direction,
            positionSide: pos.positionSide,
            marginType: pos.marginType,
            leverage: pos.leverage,
            contractSize: pos.contractSize,
          });
          pos.stopLossPrice = roundedSl;
          if (supabase) {
            await supabase.from('orders').insert({
              exchange_id: this.exchangeId,
              signal_id: pos.signalId ?? null,
              binance_order_id: slResp.orderId,
              client_order_id: retryId,
              symbol,
              side: exitSide,
              order_type: 'STOP_MARKET',
              purpose: 'STOP_LOSS',
              reduce_only: true,
              stop_price: roundedSl,
              orig_qty: pos.quantity,
              status: slResp.status,
            });
            await supabase
              .from('positions')
              .update({ stop_loss_price: roundedSl })
              .eq('exchange_id', this.exchangeId)
              .eq('symbol', symbol)
              .in('status', ['OPEN', 'PARTIAL_TP']);
          }
          return true;
        } catch (replaceErr) {
          logEvent('FATAL', 'order_manager', 'SL replacement failed after cancel; executing emergency market close', {
            exchangeId: this.exchangeId,
            symbol,
            error: replaceErr instanceof Error ? replaceErr.message : String(replaceErr),
          });
          const stepStr = String(spec.marketStepSize > 0 ? spec.marketStepSize : spec.stepSizeStr);
          await this._emergencyCloseSymbolInternal(
            symbol,
            exitSide,
            formatByStep(floorToStep(pos.quantity, stepStr), stepStr),
            spec,
            pos.direction,
            pos.positionSide,
            pos.marginType,
            pos.leverage
          );
          return false;
        }
      }
    } finally {
      this.exitOrderInFlight.delete(symbol);
    }
  }

  public async executePartialClose(
    symbol: string,
    fraction: number,
    reason: string,
    spec?: ContractSpec
  ): Promise<{ executed: boolean; closedQty: number }> {
    const pos = this.openPositions.get(symbol);
    if (!pos || pos.quantity <= 0 || this.exitOrderInFlight.has(symbol)) {
      return { executed: false, closedQty: 0 };
    }
    if (pos.adaptivePartialTriggered && reason.includes('HIGH')) {
      return { executed: false, closedQty: 0 };
    }

    this.exitOrderInFlight.add(symbol);
    const exitSide = pos.direction === 'LONG' ? 'SELL' : 'BUY';
    const stepStr = spec
      ? String(spec.marketStepSize > 0 ? spec.marketStepSize : spec.stepSizeStr)
      : '0.001';
    const minQty = spec ? (spec.marketMinQty > 0 ? spec.marketMinQty : spec.minQty) : 0.001;
    const minNotional = spec?.minNotional ?? 5;
    const contractMult = pos.contractSize ?? getContractMultiplier(spec);
    const closeId = `NQS_${crypto.randomBytes(6).toString('hex')}_PCLS`;
    const supabase = getSupabaseServiceClient();

    try {
      const rawClose = pos.quantity * Math.min(0.9, Math.max(0.1, fraction));
      let closeQty = floorToStep(rawClose, stepStr);
      const remainingAfter = floorToStep(pos.quantity - closeQty, stepStr);

      if (
        closeQty < minQty ||
        closeQty * contractMult * pos.markPrice < minNotional ||
        remainingAfter < minQty ||
        remainingAfter * contractMult * pos.markPrice < minNotional
      ) {
        const fullQty = floorToStep(pos.quantity, stepStr);
        if (fullQty < minQty) {
          return { executed: false, closedQty: 0 };
        }
        closeQty = fullQty;
      }

      let resp;
      try {
        resp = await this.restClient.placeOrder({
          symbol,
          side: exitSide,
          type: 'MARKET',
          quantity: formatByStep(closeQty, stepStr),
          reduceOnly: true,
          newClientOrderId: closeId,
          direction: pos.direction,
          positionSide: pos.positionSide,
          marginType: pos.marginType,
          leverage: pos.leverage,
          contractSize: contractMult,
        });
      } catch (placeErr) {
        if (!isExchangeApiRejection(placeErr)) {
          logEvent('WARN', 'order_manager', 'Uncertain network response on partial close; querying by clientOrderId', {
            exchangeId: this.exchangeId,
            symbol,
            clientOrderId: closeId,
          });
          resp = await this.restClient.queryOrderByClientId(symbol, closeId);
        } else {
          throw placeErr;
        }
      }

      const executedQty = Number(resp.executedQty) || 0;
      const fillPrice = Number(resp.avgPrice) || pos.markPrice;
      if (executedQty > 0) {
        this.costCalibrator.recordSlippage(symbol, pos.markPrice, fillPrice);
        pos.partialExitCount = (pos.partialExitCount ?? 0) + 1;
        pos.adaptivePartialTriggered = true;
        pos.quantity = Math.max(0, floorToStep(pos.quantity - executedQty, stepStr));
        logEvent('INFO', 'order_manager', 'Partial adaptive close executed', {
          exchangeId: this.exchangeId,
          symbol,
          reason,
          executedQty,
          remainingQty: pos.quantity,
        });

        if (supabase) {
          await supabase.from('orders').insert({
            exchange_id: this.exchangeId,
            signal_id: pos.signalId ?? null,
            binance_order_id: resp.orderId,
            client_order_id: closeId,
            symbol,
            side: exitSide,
            order_type: 'MARKET',
            purpose: 'EMERGENCY_CLOSE',
            reduce_only: true,
            orig_qty: closeQty,
            executed_qty: executedQty,
            avg_fill_price: fillPrice,
            status: resp.status,
          });

          await supabase
            .from('positions')
            .update({
              remaining_quantity: pos.quantity,
              status: pos.quantity > 0 ? 'PARTIAL_TP' : 'CLOSED',
              closed_at: pos.quantity === 0 ? new Date().toISOString() : null,
            })
            .eq('exchange_id', this.exchangeId)
            .eq('symbol', symbol)
            .in('status', ['OPEN', 'PARTIAL_TP']);
        }

        const specMap = spec ? new Map([[symbol, spec]]) : undefined;
        await this.reconcileWithBinance(specMap);
        return { executed: true, closedQty: executedQty };
      }

      return { executed: false, closedQty: 0 };
    } catch (err) {
      logEvent('ERROR', 'order_manager', 'Partial close failed', {
        exchangeId: this.exchangeId,
        symbol,
        reason,
        error: err instanceof Error ? err.message : String(err),
      });
      return { executed: false, closedQty: 0 };
    } finally {
      this.exitOrderInFlight.delete(symbol);
    }
  }

  public async closePositionMarket(
    symbol: string,
    reason: string,
    spec?: ContractSpec
  ): Promise<boolean> {
    const pos = this.openPositions.get(symbol);
    if (!pos || this.exitOrderInFlight.has(symbol)) return false;

    this.exitOrderInFlight.add(symbol);
    const exitSide = pos.direction === 'LONG' ? 'SELL' : 'BUY';
    const closeId = `NQS_${crypto.randomBytes(6).toString('hex')}_CLS`;
    const stepStr = spec
      ? String(spec.marketStepSize > 0 ? spec.marketStepSize : spec.stepSizeStr)
      : undefined;
    const qtyStr =
      spec && stepStr ? formatByStep(floorToStep(pos.quantity, stepStr), stepStr) : String(pos.quantity);
    const specMap = spec ? new Map([[symbol, spec]]) : undefined;

    try {
      // Place MARKET reduceOnly close FIRST while existing SL stays intact!
      let resp;
      try {
        resp = await this.restClient.placeOrder({
          symbol,
          side: exitSide,
          type: 'MARKET',
          quantity: qtyStr,
          reduceOnly: true,
          newClientOrderId: closeId,
          direction: pos.direction,
          positionSide: pos.positionSide,
          marginType: pos.marginType,
          leverage: pos.leverage,
          contractSize: pos.contractSize ?? getContractMultiplier(spec),
        });
      } catch (placeErr) {
        if (!isExchangeApiRejection(placeErr)) {
          logEvent('WARN', 'order_manager', 'Uncertain network response on market close; querying clientOrderId', {
            exchangeId: this.exchangeId,
            symbol,
            clientOrderId: closeId,
          });
          resp = await this.restClient.queryOrderByClientId(symbol, closeId);
        } else {
          throw placeErr;
        }
      }

      const fillPrice = Number(resp.avgPrice) || pos.markPrice;
      if (resp.status === 'FILLED' || Number(resp.executedQty) > 0) {
        this.costCalibrator.recordSlippage(symbol, pos.markPrice, fillPrice);
        logEvent('INFO', 'order_manager', 'Position closed via market order', {
          exchangeId: this.exchangeId,
          symbol,
          reason,
          avgPrice: resp.avgPrice,
        });

        await this.restClient.cancelAllOpenOrders(symbol).catch(() => undefined);
        await this.reconcileWithBinance(specMap);
        return true;
      }

      return false;
    } catch (err) {
      logEvent('ERROR', 'order_manager', 'Failed to close position', {
        exchangeId: this.exchangeId,
        symbol,
        reason,
        error: err instanceof Error ? err.message : String(err),
      });
      // Reconcile to verify exchange position & auto-restore SL if missing
      await this.reconcileWithBinance(specMap).catch(() => undefined);
      return false;
    } finally {
      this.exitOrderInFlight.delete(symbol);
    }
  }

  /**
   * Internal emergency close (caller MUST hold exitOrderInFlight or pendingSymbols for `symbol`).
   * Places MARKET reduceOnly BEFORE canceling open orders so protection is never stripped prematurely.
   */
  private async _emergencyCloseSymbolInternal(
    symbol: string,
    side: 'BUY' | 'SELL',
    qtyStr: string,
    spec?: ContractSpec,
    direction?: 'LONG' | 'SHORT',
    positionSide?: 'BOTH' | 'LONG' | 'SHORT',
    marginType?: 'ISOLATED' | 'CROSSED',
    leverage?: number
  ): Promise<boolean> {
    const emgId = `NQS_${crypto.randomBytes(6).toString('hex')}_EMG`;
    const resolvedDir = direction ?? (side === 'SELL' ? 'LONG' : 'SHORT');
    try {
      let resp;
      try {
        resp = await this.restClient.placeOrder({
          symbol,
          side,
          type: 'MARKET',
          quantity: qtyStr,
          reduceOnly: true,
          newClientOrderId: emgId,
          direction: resolvedDir,
          positionSide,
          marginType,
          leverage,
          contractSize: getContractMultiplier(spec),
        });
      } catch (err) {
        if (!isExchangeApiRejection(err)) {
          resp = await this.restClient.queryOrderByClientId(symbol, emgId);
        } else {
          throw err;
        }
      }

      const filled = resp.status === 'FILLED' || Number(resp.executedQty) > 0;
      if (filled) {
        await this.restClient.cancelAllOpenOrders(symbol).catch(() => undefined);
        return true;
      }
      return false;
    } catch (err) {
      logEvent('FATAL', 'order_manager', 'Emergency close failed', {
        exchangeId: this.exchangeId,
        symbol,
        error: err instanceof Error ? err.message : String(err),
      });
      // Verify if any stop order remains; if none, try one last protective STOP_MARKET
      try {
        const orders = await this.restClient.getOpenOrders(symbol);
        const hasStop = orders.some((o) => o.type.includes('STOP') && o.reduceOnly);
        const pos = this.openPositions.get(symbol);
        if (!hasStop && pos && spec) {
          const fallbackPx = roundToTick(
            side === 'SELL' ? pos.markPrice * 0.99 : pos.markPrice * 1.01,
            spec.tickSizeStr,
            'nearest'
          );
          await this.restClient.placeOrder({
            symbol,
            side,
            type: 'STOP_MARKET',
            quantity: qtyStr,
            stopPrice: formatByStep(fallbackPx, spec.tickSizeStr),
            closePosition: true,
            workingType: 'MARK_PRICE',
            newClientOrderId: `NQS_${crypto.randomBytes(5).toString('hex')}_FSL`,
            direction: pos.direction,
            positionSide: pos.positionSide,
            marginType: pos.marginType,
            leverage: pos.leverage,
            contractSize: pos.contractSize ?? getContractMultiplier(spec),
          });
        }
      } catch {
        // Logged above
      }
      return false;
    }
  }

  public async handleUserOrderUpdate(ev: UserOrderTradeUpdate, spec?: ContractSpec): Promise<void> {
    const supabase = getSupabaseServiceClient();
    const specMap = spec ? new Map([[ev.symbol, spec]]) : undefined;

    if (supabase) {
      await supabase
        .from('orders')
        .update({
          binance_order_id: ev.orderId,
          executed_qty: ev.cumulativeFilledQty,
          avg_fill_price: ev.averagePrice,
          status: ev.orderStatus,
        })
        .eq('exchange_id', this.exchangeId)
        .eq('client_order_id', ev.clientOrderId);

      if (ev.executionType === 'TRADE' && ev.lastFilledQty > 0 && ev.tradeId > 0) {
        await supabase.from('fills').upsert(
          {
            exchange_id: this.exchangeId,
            binance_trade_id: ev.tradeId,
            symbol: ev.symbol,
            side: ev.side,
            price: ev.lastFilledPrice,
            qty: ev.lastFilledQty,
            quote_qty: ev.lastFilledPrice * ev.lastFilledQty * getContractMultiplier(spec),
            commission: ev.commission,
            commission_asset: ev.commissionAsset,
            realized_pnl: ev.realizedProfit,
            trade_time: new Date(ev.tradeTime).toISOString(),
          },
          { onConflict: 'exchange_id,symbol,binance_trade_id' }
        );
      }
    }

    // Track every fill commission & realizedProfit deduplicated by tradeId
    const trackedPos = this.openPositions.get(ev.symbol);
    let fillWasNew = true;
    if (trackedPos && ev.executionType === 'TRADE' && ev.lastFilledQty > 0) {
      fillWasNew = this.recordTradeFill(trackedPos, {
        tradeId: ev.tradeId,
        commission: ev.commission,
        realizedPnl: ev.realizedProfit,
      });
    }

    if (ev.clientOrderId.endsWith('_TP1') && ev.orderStatus === 'FILLED') {
      const pos = this.openPositions.get(ev.symbol);
      if (pos && spec && !pos.tp1Filled) {
        pos.tp1Filled = true;
        pos.partialExitCount = (pos.partialExitCount ?? 0) + 1;
        pos.quantity = Math.max(0, pos.quantity - ev.cumulativeFilledQty);

        const beOffset = pos.entryPrice * (spec.takerCommissionRate * 2.2);
        const beStop = roundToTick(
          pos.direction === 'LONG' ? pos.entryPrice + beOffset : pos.entryPrice - beOffset,
          spec.tickSizeStr,
          'nearest'
        );
        const exitSide = pos.direction === 'LONG' ? 'SELL' : 'BUY';
        const beClientId = `NQS_${crypto.randomBytes(5).toString('hex')}_BESL`;
        const openOrdersBefore = await this.restClient.getOpenOrders(ev.symbol).catch(() => []);
        const oldSlOrders = openOrdersBefore.filter((o) => o.type.includes('STOP') && o.reduceOnly);

        let beslPlaced = false;
        let beslOrderId: number | undefined;
        let beslStatus = 'NEW';

        try {
          // Zero-Gap: place BESL BEFORE canceling old SL orders
          const beslResp = await this.restClient.placeOrder({
            symbol: ev.symbol,
            side: exitSide,
            type: 'STOP_MARKET',
            quantity: formatByStep(floorToStep(pos.quantity, spec.stepSizeStr), spec.stepSizeStr),
            stopPrice: formatByStep(beStop, spec.tickSizeStr),
            closePosition: true,
            workingType: 'MARK_PRICE',
            newClientOrderId: beClientId,
            direction: pos.direction,
            positionSide: pos.positionSide,
            marginType: pos.marginType,
            leverage: pos.leverage,
            contractSize: pos.contractSize ?? getContractMultiplier(spec),
          });
          beslPlaced = true;
          beslOrderId = beslResp.orderId;
          beslStatus = beslResp.status;

          for (const old of oldSlOrders) {
            await this.restClient.cancelOrder(ev.symbol, old.clientOrderId).catch(() => undefined);
          }
        } catch (firstErr) {
          logEvent('WARN', 'order_manager', 'BESL alongside existing SL rejected; canceling old SL and retrying', {
            exchangeId: this.exchangeId,
            symbol: ev.symbol,
            error: firstErr instanceof Error ? firstErr.message : String(firstErr),
          });
          for (const old of oldSlOrders) {
            await this.restClient.cancelOrder(ev.symbol, old.clientOrderId).catch(() => undefined);
          }

          const retryClientId = `NQS_${crypto.randomBytes(5).toString('hex')}_BESL`;
          try {
            const retryResp = await this.restClient.placeOrder({
              symbol: ev.symbol,
              side: exitSide,
              type: 'STOP_MARKET',
              quantity: formatByStep(floorToStep(pos.quantity, spec.stepSizeStr), spec.stepSizeStr),
              stopPrice: formatByStep(beStop, spec.tickSizeStr),
              closePosition: true,
              workingType: 'MARK_PRICE',
              newClientOrderId: retryClientId,
              direction: pos.direction,
              positionSide: pos.positionSide,
              marginType: pos.marginType,
              leverage: pos.leverage,
              contractSize: pos.contractSize ?? getContractMultiplier(spec),
            });
            beslPlaced = true;
            beslOrderId = retryResp.orderId;
            beslStatus = retryResp.status;
          } catch (retryErr) {
            logEvent('FATAL', 'order_manager', 'BESL placement failed after TP1; checking exchange SL and emergency closing if unprotected', {
              exchangeId: this.exchangeId,
              symbol: ev.symbol,
              error: retryErr instanceof Error ? retryErr.message : String(retryErr),
            });
            const remainingOrders = await this.restClient.getOpenOrders(ev.symbol).catch(() => []);
            const hasAnyStop = remainingOrders.some((o) => o.type.includes('STOP') && o.reduceOnly);
            if (!hasAnyStop && pos.quantity > 0 && !this.exitOrderInFlight.has(ev.symbol)) {
              this.exitOrderInFlight.add(ev.symbol);
              try {
                const stepStr = String(spec.marketStepSize > 0 ? spec.marketStepSize : spec.stepSizeStr);
                await this._emergencyCloseSymbolInternal(
                  ev.symbol,
                  exitSide,
                  formatByStep(floorToStep(pos.quantity, stepStr), stepStr),
                  spec,
                  pos.direction,
                  pos.positionSide,
                  pos.marginType,
                  pos.leverage
                );
                await this.reconcileWithBinance(specMap);
              } finally {
                this.exitOrderInFlight.delete(ev.symbol);
              }
            }
          }
        }

        if (beslPlaced) {
          pos.stopLossPrice = beStop;
          if (supabase) {
            await supabase.from('orders').insert({
              exchange_id: this.exchangeId,
              signal_id: pos.signalId ?? null,
              binance_order_id: beslOrderId,
              client_order_id: beClientId,
              symbol: ev.symbol,
              side: exitSide,
              order_type: 'STOP_MARKET',
              purpose: 'STOP_LOSS',
              reduce_only: true,
              stop_price: beStop,
              orig_qty: pos.quantity,
              status: beslStatus,
            });

            await supabase
              .from('positions')
              .update({
                status: 'PARTIAL_TP',
                tp1_filled: true,
                remaining_quantity: pos.quantity,
                stop_loss_price: beStop,
              })
              .eq('exchange_id', this.exchangeId)
              .eq('symbol', ev.symbol)
              .in('status', ['OPEN', 'PARTIAL_TP']);
          }

          // Re-verify / update TP2 cleanly in isolated try/catch so BESL stays intact if TP2 fails
          if (pos.takeProfit2Price && pos.quantity > 0) {
            const existingTp2 = openOrdersBefore.find(
              (o) => o.type.includes('TAKE_PROFIT') && o.reduceOnly && !o.clientOrderId.endsWith('_TP1')
            );
            const targetTp2Qty = floorToStep(pos.quantity, spec.stepSizeStr);
            if (targetTp2Qty >= spec.minQty) {
              if (!existingTp2 || Math.abs(existingTp2.origQty - targetTp2Qty) > spec.stepSize) {
                if (existingTp2) {
                  await this.restClient.cancelOrder(ev.symbol, existingTp2.clientOrderId).catch(() => undefined);
                }
                const tp2Stop = roundToTick(pos.takeProfit2Price, spec.tickSizeStr, 'nearest');
                const tp2ClientId = `NQS_${crypto.randomBytes(5).toString('hex')}_TP2`;
                try {
                  const tp2Resp = await this.restClient.placeOrder({
                    symbol: ev.symbol,
                    side: exitSide,
                    type: 'TAKE_PROFIT_MARKET',
                    quantity: formatByStep(targetTp2Qty, spec.stepSizeStr),
                    stopPrice: formatByStep(tp2Stop, spec.tickSizeStr),
                    reduceOnly: true,
                    workingType: 'MARK_PRICE',
                    newClientOrderId: tp2ClientId,
                    direction: pos.direction,
                    positionSide: pos.positionSide,
                    marginType: pos.marginType,
                    leverage: pos.leverage,
                    contractSize: pos.contractSize ?? getContractMultiplier(spec),
                  });
                  if (supabase) {
                    await supabase.from('orders').insert({
                      exchange_id: this.exchangeId,
                      signal_id: pos.signalId ?? null,
                      binance_order_id: tp2Resp.orderId,
                      client_order_id: tp2ClientId,
                      symbol: ev.symbol,
                      side: exitSide,
                      order_type: 'TAKE_PROFIT_MARKET',
                      purpose: 'TAKE_PROFIT_2',
                      reduce_only: true,
                      stop_price: tp2Stop,
                      orig_qty: targetTp2Qty,
                      status: tp2Resp.status,
                    });
                  }
                } catch (tp2Err) {
                  logEvent('WARN', 'order_manager', 'TP2 re-attachment after TP1 failed (BESL remains active)', {
                    exchangeId: this.exchangeId,
                    symbol: ev.symbol,
                    error: tp2Err instanceof Error ? tp2Err.message : String(tp2Err),
                  });
                }
              }
            }
          }

          await dispatchNotification({
            exchangeId: this.exchangeId,
            eventType: 'TP_HIT',
            severity: 'SUCCESS',
            title: `[${this.exchangeId.toUpperCase()}] تحقق الهدف الأول — ${ev.symbol}`,
            body: `تم تأمين الجزء المتبقي عند نقطة التعادل (${beStop}).`,
            metadata: { exchangeId: this.exchangeId, symbol: ev.symbol },
          });
        }
      }
      return;
    }

    // Handle partial reduceOnly exits cleanly without prematurely marking position closed or double-subtracting duplicate fills
    if (ev.reduceOnly && ev.orderStatus === 'PARTIALLY_FILLED' && ev.lastFilledQty > 0) {
      const pos = this.openPositions.get(ev.symbol);
      if (pos && (fillWasNew || ev.tradeId === 0)) {
        pos.quantity = Math.max(0, pos.quantity - ev.lastFilledQty);
        if (supabase) {
          await supabase
            .from('positions')
            .update({ remaining_quantity: pos.quantity, status: 'PARTIAL_TP' })
            .eq('exchange_id', this.exchangeId)
            .eq('symbol', ev.symbol)
            .in('status', ['OPEN', 'PARTIAL_TP']);
        }
      }
      return;
    }

    if (
      ev.reduceOnly &&
      ev.orderStatus === 'FILLED' &&
      !ev.clientOrderId.endsWith('_TP1') &&
      (ev.clientOrderId.endsWith('_SL') ||
        ev.clientOrderId.endsWith('_SLU') ||
        ev.clientOrderId.endsWith('_SLR') ||
        ev.clientOrderId.endsWith('_BESL') ||
        ev.clientOrderId.endsWith('_TP2') ||
        ev.clientOrderId.endsWith('_CLS') ||
        ev.clientOrderId.endsWith('_PCLS') ||
        ev.clientOrderId.endsWith('_EMG') ||
        ev.realizedProfit !== 0)
    ) {
      await this.reconcileWithBinance(specMap);
      const stillOpen = this.openPositions.has(ev.symbol);
      if (!stillOpen) {
        const snap = this.closedTradeSnapshots.get(ev.symbol);
        this.closedTradeSnapshots.delete(ev.symbol);

        const openedAtMs = snap?.openedAt ?? ev.tradeTime;
        // Phase 2: Reconcile exact entry + partial + final fills & commissions + actual FUNDING_FEE from exchange REST
        let totalGrossPnl = snap?.realizedPnlAccumulated ?? ev.realizedProfit;
        let totalCommission = snap?.totalCommissionPaid ?? 0;
        let fundingFeeCost = snap?.fundingFeesPaid ?? 0;

        if (snap) {
          const userTrades = await this.restClient
            .getUserTrades(ev.symbol, 100, Math.max(0, openedAtMs - 5000))
            .catch(() => []);
          if (userTrades.length > 0) {
            for (const ut of userTrades) {
              if (ut.time >= openedAtMs - 5000 && ut.time <= ev.tradeTime + 60_000) {
                this.recordTradeFill(snap, {
                  tradeId: ut.id,
                  commission: ut.commission,
                  realizedPnl: ut.realizedPnl,
                });
              }
            }
            totalGrossPnl = snap.realizedPnlAccumulated ?? totalGrossPnl;
            totalCommission = snap.totalCommissionPaid ?? totalCommission;
          } else {
            // Fallback when REST userTrades unavailable: include estimated/recorded entry commission once if tradeIds didn't capture entry fill
            if ((snap.processedTradeIds?.length ?? 0) <= 1 && snap.entryCommissionPaid) {
              totalCommission += snap.entryCommissionPaid;
            }
            if (totalGrossPnl === 0) totalGrossPnl = ev.realizedProfit;
            if (totalCommission === 0) totalCommission = ev.commission;
          }

          const fundingIncomeRows = await this.restClient
            .getIncomeHistory('FUNDING_FEE', Math.max(0, openedAtMs - 5000), 100)
            .catch(() => []);
          if (fundingIncomeRows.length > 0) {
            const netFundingIncome = fundingIncomeRows
              .filter(
                (r) =>
                  r.symbol === ev.symbol &&
                  r.incomeType === 'FUNDING_FEE' &&
                  r.time >= openedAtMs - 1000 &&
                  r.time <= ev.tradeTime + 60_000
              )
              .reduce((sum, r) => sum + r.income, 0);
            // Negative exchange income = funding fee paid (positive cost)
            fundingFeeCost = Number((-netFundingIncome).toFixed(6));
          }
        } else {
          totalGrossPnl = ev.realizedProfit;
          totalCommission = ev.commission;
        }

        const netPnl = Number((totalGrossPnl - totalCommission - fundingFeeCost).toFixed(6));
        const outcome = netPnl > 0 ? 'WIN' : netPnl < 0 ? 'LOSS' : 'BREAKEVEN';
        const entryPrice = snap?.entryPrice ?? ev.averagePrice;
        const exitPrice = ev.lastFilledPrice || ev.averagePrice;
        const leverage = snap?.leverage ?? 1;
        const totalQty = snap?.initialQuantity ?? ev.cumulativeFilledQty;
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

        const peakNetPnl = snap?.peakNetPnl ?? Math.max(0, netPnl);
        const protectedPnl = snap?.trailingFloorNetPnl ?? netPnl;
        const leftOnTablePnl = Math.max(0, peakNetPnl - netPnl);
        const isEarlyAdaptive = ev.clientOrderId.endsWith('_CLS') || ev.clientOrderId.endsWith('_PCLS');
        const exitSlippageBps = this.costCalibrator.recordSlippage(
          ev.symbol,
          snap?.markPrice ?? exitPrice,
          exitPrice
        );
        const exitReason = ev.clientOrderId.includes('_BESL')
          ? 'BREAKEVEN_STOP'
          : ev.clientOrderId.includes('_SL')
            ? 'STOP_LOSS'
            : ev.clientOrderId.includes('_TP2')
              ? 'TAKE_PROFIT_2'
              : ev.clientOrderId.includes('_PCLS')
                ? 'ADAPTIVE_PARTIAL_EXIT'
                : ev.clientOrderId.includes('_CLS')
                  ? snap?.lastIntelEval?.action ?? 'ADAPTIVE_EARLY_EXIT'
                  : ev.clientOrderId.includes('_EMG')
                    ? 'EMERGENCY_CLOSE'
                    : 'EXIT_FILL';

        if (supabase) {
          const { data: tradeRow } = await supabase
            .from('trade_history')
            .insert({
              exchange_id: this.exchangeId,
              signal_id: snap?.signalId ?? null,
              symbol: ev.symbol,
              strategy: snap?.strategy ?? 'LIQUIDITY_HARVEST',
              direction: snap?.direction ?? (ev.side === 'SELL' ? 'LONG' : 'SHORT'),
              leverage,
              entry_price: entryPrice,
              exit_price: exitPrice,
              quantity: totalQty,
              gross_pnl: Number(totalGrossPnl.toFixed(6)),
              total_commission: Number(totalCommission.toFixed(6)),
              funding_fee: fundingFeeCost,
              net_pnl: netPnl,
              peak_net_pnl: Number(peakNetPnl.toFixed(6)),
              protected_pnl: Number(protectedPnl.toFixed(6)),
              left_on_table_pnl: Number(leftOnTablePnl.toFixed(6)),
              early_exit_triggered: isEarlyAdaptive,
              actual_slippage_bps: exitSlippageBps,
              return_pct: Number(returnPct.toFixed(4)),
              r_multiple: Number(rMultiple.toFixed(4)),
              mae_pct: Number((snap?.maePct ?? 0).toFixed(4)),
              mfe_pct: Number((snap?.mfePct ?? 0).toFixed(4)),
              duration_seconds: durationSec,
              exit_reason: exitReason,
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
                actual_total_commission: Number(totalCommission.toFixed(6)),
                actual_slippage_bps: Number((((snap.entrySlippageBps ?? 0) + exitSlippageBps) / 2).toFixed(3)),
              })
              .eq('exchange_id', this.exchangeId)
              .eq('signal_id', snap.signalId);

            // Continuous Learning Feedback: strictly label the exact ml_features row belonging to this trade via signal_id
            const labelPayload = {
              label: netPnl > 0 ? 1 : 0,
              realized_r: Number(rMultiple.toFixed(4)),
              early_exit_reason: isEarlyAdaptive ? exitReason : null,
              protected_pnl: Number(protectedPnl.toFixed(6)),
              left_on_table_pnl: Number(leftOnTablePnl.toFixed(6)),
            };

            const { data: labeledRows } = await supabase
              .from('ml_features')
              .update(labelPayload)
              .eq('exchange_id', this.exchangeId)
              .eq('signal_id', snap.signalId)
              .is('label', null)
              .select('id');

            if ((!labeledRows || labeledRows.length === 0) && snap.signalCandleCloseTime) {
              await supabase
                .from('ml_features')
                .update(labelPayload)
                .eq('exchange_id', this.exchangeId)
                .eq('symbol', ev.symbol)
                .eq('candle_close_time', new Date(snap.signalCandleCloseTime).toISOString())
                .is('label', null);
            }
          }
        }

        await dispatchNotification({
          exchangeId: this.exchangeId,
          eventType: netPnl >= 0 ? 'TRADE_EXIT' : 'SL_HIT',
          severity: netPnl >= 0 ? 'SUCCESS' : 'WARNING',
          title: `[${this.exchangeId.toUpperCase()}] إغلاق صفقة ${ev.symbol}`,
          body: `صافي النتيجة: ${netPnl >= 0 ? '+' : ''}${netPnl.toFixed(4)} USDT`,
          metadata: { exchangeId: this.exchangeId, symbol: ev.symbol, netPnl },
        });
      }
    }
  }
}
