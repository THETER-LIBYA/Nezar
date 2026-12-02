import crypto from 'node:crypto';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { floorToStep, getContractMultiplier, roundToTick, validateOrderFilters } from '../binance/filters';
import type {
  ContractSpec,
  EngineSettings,
  ExchangeId,
  OrderBookSnapshot,
  PaperAccountSnapshot,
  PaperPositionState,
  PaperTradeRecord,
  SignalCandidate,
} from '../types';
import { logEvent } from '../utils/logger';

export class AutonomousPaperTradingManager {
  private positions = new Map<string, PaperPositionState>();
  private recentTrades: PaperTradeRecord[] = [];
  private entryCommissionByPosId = new Map<string, number>();
  private initialQtyByPosId = new Map<string, number>();
  private account: PaperAccountSnapshot;
  private hydratedFromDb = false;

  constructor(
    public readonly exchangeId: ExchangeId,
    initialBalance = 1000
  ) {
    this.account = {
      exchangeId,
      initialBalance,
      walletBalance: initialBalance,
      availableBalance: initialBalance,
      realizedPnl: 0,
      unrealizedPnl: 0,
      totalCommission: 0,
      tradesCount: 0,
      winsCount: 0,
      lossesCount: 0,
      updatedAt: Date.now(),
    };
  }

  public getAccountSnapshot(): PaperAccountSnapshot {
    return { ...this.account };
  }

  public getOpenPositions(): PaperPositionState[] {
    return Array.from(this.positions.values()).map((p) => ({ ...p }));
  }

  public getRecentTrades(): PaperTradeRecord[] {
    return [...this.recentTrades];
  }

  public async hydrateFromSupabase(): Promise<void> {
    if (this.hydratedFromDb) return;
    const supabase = getSupabaseServiceClient();
    if (!supabase) return;

    try {
      const [{ data: acct }, { data: openPos }, { data: trades }] = await Promise.all([
        supabase.from('paper_accounts').select('*').eq('exchange_id', this.exchangeId).maybeSingle(),
        supabase.from('paper_positions').select('*').eq('exchange_id', this.exchangeId),
        supabase
          .from('paper_trades')
          .select('*')
          .eq('exchange_id', this.exchangeId)
          .order('closed_at', { ascending: false })
          .limit(30),
      ]);

      if (acct) {
        this.account = {
          exchangeId: this.exchangeId,
          initialBalance: Number(acct.initial_balance),
          walletBalance: Number(acct.wallet_balance),
          availableBalance: Number(acct.available_balance),
          realizedPnl: Number(acct.realized_pnl),
          unrealizedPnl: Number(acct.unrealized_pnl),
          totalCommission: Number(acct.total_commission),
          tradesCount: Number(acct.trades_count),
          winsCount: Number(acct.wins_count),
          lossesCount: Number(acct.losses_count),
          updatedAt: Date.now(),
        };
      }

      if (openPos) {
        for (const p of openPos) {
          const posState: PaperPositionState = {
            id: String(p.id),
            exchangeId: this.exchangeId,
            symbol: String(p.symbol),
            strategy: p.strategy === 'LIQUIDITY_REVERSAL' ? 'LIQUIDITY_REVERSAL' : 'MOMENTUM_HARVEST',
            direction: p.direction === 'SHORT' ? 'SHORT' : 'LONG',
            contractSize: Number(p.contract_size || 1),
            quantity: Number(p.quantity),
            entryPrice: Number(p.entry_price),
            markPrice: Number(p.mark_price),
            stopLossPrice: Number(p.stop_loss_price),
            takeProfit1Price: Number(p.take_profit_1_price),
            takeProfit2Price: Number(p.take_profit_2_price),
            tp1Filled: Boolean(p.tp1_filled),
            leverage: Number(p.leverage || 5),
            initialMargin: Number(p.initial_margin || 0),
            unrealizedPnl: Number(p.unrealized_pnl || 0),
            peakNetPnl: Number(p.peak_net_pnl || 0),
            trailingFloorNetPnl: p.trailing_floor_net_pnl !== null ? Number(p.trailing_floor_net_pnl) : null,
            signalId: p.signal_id ? String(p.signal_id) : undefined,
            modelVersion: p.model_version ? String(p.model_version) : undefined,
            mlPredictedProb: p.ml_predicted_prob !== null ? Number(p.ml_predicted_prob) : null,
            marketRegime: p.market_regime ?? undefined,
            openedAt: p.opened_at ? new Date(p.opened_at).getTime() : Date.now(),
          };
          this.positions.set(posState.symbol, posState);
          this.initialQtyByPosId.set(posState.id, posState.quantity);
        }
      }

      if (trades) {
        this.recentTrades = trades.map((t) => ({
          id: String(t.id),
          exchangeId: this.exchangeId,
          symbol: String(t.symbol),
          strategy: t.strategy === 'LIQUIDITY_REVERSAL' ? 'LIQUIDITY_REVERSAL' : 'MOMENTUM_HARVEST',
          direction: t.direction === 'SHORT' ? 'SHORT' : 'LONG',
          contractSize: Number(t.contract_size || 1),
          quantity: Number(t.quantity),
          leverage: Number(t.leverage || 5),
          entryPrice: Number(t.entry_price),
          exitPrice: Number(t.exit_price),
          grossPnl: Number(t.gross_pnl),
          totalCommission: Number(t.total_commission),
          netPnl: Number(t.net_pnl),
          rMultiple: Number(t.r_multiple),
          exitReason: String(t.exit_reason),
          outcome: t.outcome === 'WIN' ? 'WIN' : t.outcome === 'LOSS' ? 'LOSS' : 'BREAKEVEN',
          marketRegime: t.market_regime ?? undefined,
          mlPredictedProb: t.ml_predicted_prob !== null ? Number(t.ml_predicted_prob) : null,
          modelVersion: t.model_version ?? undefined,
          openedAt: String(t.opened_at),
          closedAt: String(t.closed_at),
        }));
      }

      this.hydratedFromDb = true;
    } catch {
      // Non-fatal if migration 002 hasn't been applied yet on external Supabase
    }
  }

  public async evaluateSignalEntry(params: {
    signal: SignalCandidate;
    spec: ContractSpec;
    book: OrderBookSnapshot;
    settings: EngineSettings;
  }): Promise<PaperPositionState | null> {
    const { signal, spec, book, settings } = params;
    if (this.positions.has(signal.symbol)) return null;
    if (this.positions.size >= settings.maxOpenPositions) return null;
    if (!book.synced || book.bestBid <= 0 || book.bestAsk <= 0) return null;

    // Require minimum positive R:R; if ML champion is loaded respect a relaxed paper exploration threshold
    if (
      signal.calibratedProbability !== null &&
      signal.calibratedProbability < Math.max(0.48, settings.minMlProbability - 0.06)
    ) {
      return null;
    }

    const contractMult = getContractMultiplier(spec);
    const slippageMult = 0.00015; // 1.5 bps simulated taker slippage beyond top of book
    const rawFillPrice =
      signal.direction === 'LONG' ? book.bestAsk * (1 + slippageMult) : book.bestBid * (1 - slippageMult);
    const fillPrice = roundToTick(rawFillPrice, spec.tickSizeStr, 'nearest');

    const stopDist = Math.abs(fillPrice - signal.stopPrice);
    const stopDistPct = fillPrice > 0 ? stopDist / fillPrice : 0;
    if (stopDistPct <= 0.0005 || stopDistPct > 0.05) return null;

    const riskBudget = Math.max(1, this.account.availableBalance * (settings.maxRiskPerTradePct / 100));
    const targetNotional = riskBudget / (stopDistPct + spec.takerCommissionRate * 2);
    const maxAggregate = this.account.walletBalance * (settings.maxAggregateExposurePct / 100);
    const usedExposure = Array.from(this.positions.values()).reduce(
      (s, p) => s + p.quantity * p.contractSize * p.markPrice,
      0
    );
    const cappedNotional = Math.min(targetNotional, Math.max(0, maxAggregate - usedExposure));
    if (cappedNotional < spec.minNotional) return null;

    const rawQty = cappedNotional / (fillPrice * contractMult);
    const check = validateOrderFilters(spec, rawQty, fillPrice, true);
    if (!check.valid) return null;

    const leverage = Math.max(1, Math.min(settings.maxLeveragePolicy, spec.maxLeverage));
    const actualNotional = check.adjustedQty * contractMult * fillPrice;
    const initialMargin = actualNotional / leverage;
    if (initialMargin > this.account.availableBalance * 0.9) return null;

    const entryFee = actualNotional * spec.takerCommissionRate;
    const id = crypto.randomUUID();
    const pos: PaperPositionState = {
      id,
      exchangeId: this.exchangeId,
      symbol: signal.symbol,
      strategy: signal.strategy,
      direction: signal.direction,
      contractSize: contractMult,
      quantity: check.adjustedQty,
      entryPrice: fillPrice,
      markPrice: fillPrice,
      stopLossPrice: roundToTick(signal.stopPrice, spec.tickSizeStr, 'nearest'),
      takeProfit1Price: roundToTick(signal.tp1Price, spec.tickSizeStr, 'nearest'),
      takeProfit2Price: roundToTick(signal.tp2Price, spec.tickSizeStr, 'nearest'),
      tp1Filled: false,
      leverage,
      initialMargin,
      unrealizedPnl: -entryFee,
      peakNetPnl: 0,
      trailingFloorNetPnl: null,
      signalId: signal.id,
      modelVersion: signal.modelVersion,
      mlPredictedProb: signal.calibratedProbability,
      marketRegime: signal.marketRegime,
      openedAt: Date.now(),
    };

    this.positions.set(pos.symbol, pos);
    this.entryCommissionByPosId.set(id, entryFee);
    this.initialQtyByPosId.set(id, pos.quantity);
    this.account.availableBalance = Math.max(0, Number((this.account.availableBalance - initialMargin - entryFee).toFixed(6)));
    this.account.totalCommission = Number((this.account.totalCommission + entryFee).toFixed(6));
    this.account.updatedAt = Date.now();
    this.recomputeUnrealizedTotal();

    const supabase = getSupabaseServiceClient();
    if (supabase) {
      void supabase.from('paper_positions').upsert({
        id: pos.id,
        exchange_id: this.exchangeId,
        symbol: pos.symbol,
        strategy: pos.strategy,
        direction: pos.direction,
        contract_size: pos.contractSize,
        quantity: pos.quantity,
        entry_price: pos.entryPrice,
        mark_price: pos.markPrice,
        stop_loss_price: pos.stopLossPrice,
        take_profit_1_price: pos.takeProfit1Price,
        take_profit_2_price: pos.takeProfit2Price,
        tp1_filled: false,
        leverage: pos.leverage,
        initial_margin: pos.initialMargin,
        unrealized_pnl: pos.unrealizedPnl,
        peak_net_pnl: pos.peakNetPnl,
        trailing_floor_net_pnl: pos.trailingFloorNetPnl,
        signal_id: pos.signalId ?? null,
        model_version: pos.modelVersion ?? null,
        ml_predicted_prob: pos.mlPredictedProb ?? null,
        market_regime: pos.marketRegime ?? null,
        opened_at: new Date(pos.openedAt).toISOString(),
      });

      void supabase.from('ml_features').upsert(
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

      void this.persistAccount();
    }

    logEvent('INFO', 'paper_trader', 'Opened autonomous paper position', {
      exchangeId: this.exchangeId,
      symbol: pos.symbol,
      direction: pos.direction,
      qty: pos.quantity,
      contractSize: pos.contractSize,
      entryPrice: pos.entryPrice,
    });

    return pos;
  }

  public async onPriceTick(
    symbol: string,
    markPrice: number,
    spec?: ContractSpec,
    timeStopSeconds = 240
  ): Promise<PaperTradeRecord | null> {
    const pos = this.positions.get(symbol);
    if (!pos || markPrice <= 0) return null;

    pos.markPrice = markPrice;
    const grossUnreal =
      pos.direction === 'LONG'
        ? (markPrice - pos.entryPrice) * pos.quantity * pos.contractSize
        : (pos.entryPrice - markPrice) * pos.quantity * pos.contractSize;

    const takerRate = spec?.takerCommissionRate ?? 0.0005;
    const estExitFee = pos.quantity * pos.contractSize * markPrice * takerRate;
    const netUnreal = grossUnreal - estExitFee;
    pos.unrealizedPnl = Number(netUnreal.toFixed(6));
    pos.peakNetPnl = Math.max(pos.peakNetPnl, netUnreal);

    // Trailing protection floor after significant gain
    if (pos.tp1Filled && pos.peakNetPnl > pos.initialMargin * 0.025) {
      const floor = Number((pos.peakNetPnl * 0.55).toFixed(6));
      pos.trailingFloorNetPnl = pos.trailingFloorNetPnl !== null ? Math.max(pos.trailingFloorNetPnl, floor) : floor;
    }
    this.recomputeUnrealizedTotal();

    const isLong = pos.direction === 'LONG';
    const hitSl = isLong ? markPrice <= pos.stopLossPrice : markPrice >= pos.stopLossPrice;
    if (hitSl) {
      return this.closePaperPosition(pos, pos.stopLossPrice, pos.tp1Filled ? 'BREAKEVEN_STOP' : 'STOP_LOSS', spec);
    }

    // Check TP1 partial lock & move SL to breakeven
    const hitTp1 = !pos.tp1Filled && (isLong ? markPrice >= pos.takeProfit1Price : markPrice <= pos.takeProfit1Price);
    if (hitTp1 && spec) {
      const halfQty = floorToStep(pos.quantity * 0.5, spec.stepSizeStr);
      if (halfQty >= spec.minQty && pos.quantity - halfQty >= spec.minQty) {
        pos.tp1Filled = true;
        pos.quantity = floorToStep(pos.quantity - halfQty, spec.stepSizeStr);
        const partialGross =
          (isLong ? pos.takeProfit1Price - pos.entryPrice : pos.entryPrice - pos.takeProfit1Price) *
          halfQty *
          pos.contractSize;
        const partialFee = halfQty * pos.contractSize * pos.takeProfit1Price * takerRate;
        const partialNet = partialGross - partialFee;
        this.account.realizedPnl = Number((this.account.realizedPnl + partialNet).toFixed(6));
        this.account.walletBalance = Number((this.account.walletBalance + partialNet).toFixed(6));
        this.account.availableBalance = Number((this.account.availableBalance + partialNet + pos.initialMargin * 0.5).toFixed(6));
        this.account.totalCommission = Number((this.account.totalCommission + partialFee).toFixed(6));
        pos.initialMargin = Number((pos.initialMargin * 0.5).toFixed(6));
        const beOffset = pos.entryPrice * takerRate * 2.2;
        pos.stopLossPrice = roundToTick(
          isLong ? pos.entryPrice + beOffset : pos.entryPrice - beOffset,
          spec.tickSizeStr,
          'nearest'
        );
      } else {
        pos.tp1Filled = true;
        pos.stopLossPrice = pos.entryPrice;
      }
    }

    const hitTp2 = isLong ? markPrice >= pos.takeProfit2Price : markPrice <= pos.takeProfit2Price;
    if (hitTp2) {
      return this.closePaperPosition(pos, pos.takeProfit2Price, 'TAKE_PROFIT_2', spec);
    }

    if (pos.trailingFloorNetPnl !== null && netUnreal <= pos.trailingFloorNetPnl) {
      return this.closePaperPosition(pos, markPrice, 'PROFIT_PROTECT', spec);
    }

    if (Date.now() - pos.openedAt >= timeStopSeconds * 1000 && netUnreal <= 0) {
      return this.closePaperPosition(pos, markPrice, 'TIME_STOP', spec);
    }

    return null;
  }

  private async closePaperPosition(
    pos: PaperPositionState,
    rawExitPrice: number,
    exitReason: string,
    spec?: ContractSpec
  ): Promise<PaperTradeRecord> {
    this.positions.delete(pos.symbol);

    const exitPrice = spec ? roundToTick(rawExitPrice, spec.tickSizeStr, 'nearest') : rawExitPrice;
    const takerRate = spec?.takerCommissionRate ?? 0.0005;
    const grossPnl =
      pos.direction === 'LONG'
        ? (exitPrice - pos.entryPrice) * pos.quantity * pos.contractSize
        : (pos.entryPrice - exitPrice) * pos.quantity * pos.contractSize;
    const exitCommission = pos.quantity * pos.contractSize * exitPrice * takerRate;
    const entryCommission = this.entryCommissionByPosId.get(pos.id) ?? 0;
    const initialQty = this.initialQtyByPosId.get(pos.id) ?? pos.quantity;
    this.entryCommissionByPosId.delete(pos.id);
    this.initialQtyByPosId.delete(pos.id);

    const netPnl = Number((grossPnl - exitCommission).toFixed(6));
    const riskDist = Math.max(pos.entryPrice * 0.001, Math.abs(pos.entryPrice - pos.stopLossPrice));
    const rMultiple =
      ((pos.direction === 'LONG' ? exitPrice - pos.entryPrice : pos.entryPrice - exitPrice) / riskDist);

    const totalComm = Number((entryCommission + exitCommission).toFixed(6));
    const outcome: 'WIN' | 'LOSS' | 'BREAKEVEN' = netPnl > 0 ? 'WIN' : netPnl < 0 ? 'LOSS' : 'BREAKEVEN';

    this.account.walletBalance = Number((this.account.walletBalance + netPnl).toFixed(6));
    this.account.availableBalance = Number(
      (this.account.availableBalance + pos.initialMargin + netPnl).toFixed(6)
    );
    this.account.realizedPnl = Number((this.account.realizedPnl + netPnl).toFixed(6));
    this.account.totalCommission = Number((this.account.totalCommission + exitCommission).toFixed(6));
    this.account.tradesCount += 1;
    if (outcome === 'WIN') this.account.winsCount += 1;
    else if (outcome === 'LOSS') this.account.lossesCount += 1;
    this.account.updatedAt = Date.now();
    this.recomputeUnrealizedTotal();

    const record: PaperTradeRecord = {
      id: pos.id,
      exchangeId: this.exchangeId,
      symbol: pos.symbol,
      strategy: pos.strategy,
      direction: pos.direction,
      contractSize: pos.contractSize,
      quantity: initialQty,
      leverage: pos.leverage,
      entryPrice: pos.entryPrice,
      exitPrice,
      grossPnl: Number(grossPnl.toFixed(6)),
      totalCommission: totalComm,
      netPnl,
      rMultiple: Number(rMultiple.toFixed(4)),
      exitReason,
      outcome,
      marketRegime: pos.marketRegime,
      mlPredictedProb: pos.mlPredictedProb ?? null,
      modelVersion: pos.modelVersion,
      openedAt: new Date(pos.openedAt).toISOString(),
      closedAt: new Date().toISOString(),
    };

    this.recentTrades.unshift(record);
    if (this.recentTrades.length > 50) this.recentTrades.pop();

    const supabase = getSupabaseServiceClient();
    if (supabase) {
      await Promise.all([
        supabase.from('paper_positions').delete().eq('id', pos.id),
        supabase.from('paper_trades').insert({
          id: record.id,
          exchange_id: this.exchangeId,
          signal_id: pos.signalId ?? null,
          symbol: record.symbol,
          strategy: record.strategy,
          direction: record.direction,
          contract_size: record.contractSize,
          quantity: record.quantity,
          leverage: record.leverage,
          entry_price: record.entryPrice,
          exit_price: record.exitPrice,
          gross_pnl: record.grossPnl,
          total_commission: record.totalCommission,
          net_pnl: record.netPnl,
          r_multiple: record.rMultiple,
          exit_reason: record.exitReason,
          outcome: record.outcome,
          market_regime: record.marketRegime ?? null,
          ml_predicted_prob: record.mlPredictedProb ?? null,
          model_version: record.modelVersion ?? null,
          opened_at: record.openedAt,
          closed_at: record.closedAt,
        }),
        this.persistAccount(),
      ]);

      // Feed closed paper trade outcome directly into exchange-specific ML feature labels
      if (pos.signalId) {
        await supabase
          .from('ml_features')
          .update({
            label: netPnl > 0 ? 1 : 0,
            realized_r: record.rMultiple,
            early_exit_reason: exitReason,
          })
          .eq('exchange_id', this.exchangeId)
          .eq('signal_id', pos.signalId)
          .is('label', null);
      }
    }

    logEvent('INFO', 'paper_trader', 'Closed autonomous paper position', {
      exchangeId: this.exchangeId,
      symbol: record.symbol,
      netPnl: record.netPnl,
      exitReason,
      outcome: record.outcome,
    });

    return record;
  }

  private recomputeUnrealizedTotal(): void {
    const sum = Array.from(this.positions.values()).reduce((acc, p) => acc + p.unrealizedPnl, 0);
    this.account.unrealizedPnl = Number(sum.toFixed(6));
  }

  private async persistAccount(): Promise<void> {
    const supabase = getSupabaseServiceClient();
    if (!supabase) return;
    await supabase.from('paper_accounts').upsert(
      {
        exchange_id: this.exchangeId,
        initial_balance: this.account.initialBalance,
        wallet_balance: this.account.walletBalance,
        available_balance: this.account.availableBalance,
        realized_pnl: this.account.realizedPnl,
        unrealized_pnl: this.account.unrealizedPnl,
        total_commission: this.account.totalCommission,
        trades_count: this.account.tradesCount,
        wins_count: this.account.winsCount,
        losses_count: this.account.lossesCount,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'exchange_id' }
    );
  }
}
