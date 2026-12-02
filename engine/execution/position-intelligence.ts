import { estimateRealCloseCost } from '../risk/risk-engine';
import { roundToTick } from '../binance/filters';
import type {
  Candle,
  ContractSpec,
  LiquidityMap,
  OpenPositionState,
  OrderBookSnapshot,
  OrderFlowMetrics,
  PositionIntelligenceEvaluation,
  PositionManagementAction,
  PositionRiskLevel,
} from '../types';

export interface PositionIntelligenceInput {
  position: OpenPositionState;
  spec?: ContractSpec;
  book: OrderBookSnapshot | null;
  orderflow: OrderFlowMetrics;
  liquidityMap: LiquidityMap | null;
  candles1m: Candle[];
  candles5m: Candle[];
  adaptiveSlippageBps?: number;
  now?: number;
}

function sigmoid(x: number): number {
  const c = Math.max(-18, Math.min(18, x));
  return 1 / (1 + Math.exp(-c));
}

function detectShortTermTrend(candles: Candle[]): 'BULLISH' | 'BEARISH' | 'NEUTRAL' {
  const closed = candles.filter((c) => c.isClosed);
  if (closed.length < 6) return 'NEUTRAL';
  const slice = closed.slice(-6);
  const first = slice[0].close;
  const last = slice[slice.length - 1].close;
  if (first <= 0) return 'NEUTRAL';
  const pct = (last - first) / first;
  if (pct > 0.0012) return 'BULLISH';
  if (pct < -0.0012) return 'BEARISH';
  return 'NEUTRAL';
}

export class PositionIntelligenceManager {
  private readonly lastEvalAtBySymbol = new Map<string, number>();
  private readonly normalSpreadBySymbol = new Map<string, number>();

  public resetSymbol(symbol: string): void {
    this.lastEvalAtBySymbol.delete(symbol);
    this.normalSpreadBySymbol.delete(symbol);
  }

  public shouldThrottle(symbol: string, now = Date.now(), minIntervalMs = 950): boolean {
    const prev = this.lastEvalAtBySymbol.get(symbol) ?? 0;
    return now - prev < minIntervalMs;
  }

  public evaluatePosition(input: PositionIntelligenceInput): PositionIntelligenceEvaluation {
    const now = input.now ?? Date.now();
    const { position, spec, book, orderflow, liquidityMap } = input;
    this.lastEvalAtBySymbol.set(position.symbol, now);

    const markPrice =
      position.markPrice > 0
        ? position.markPrice
        : book && book.midPrice > 0
          ? book.midPrice
          : position.entryPrice;

    const contractMult =
      position.contractSize && position.contractSize > 0
        ? position.contractSize
        : spec?.contractSize && spec.contractSize > 0
          ? spec.contractSize
          : 1;
    const remainingNotional = Math.abs(position.quantity * contractMult * markPrice);
    const grossUnrealizedPnl =
      position.direction === 'LONG'
        ? (markPrice - position.entryPrice) * position.quantity * contractMult
        : (position.entryPrice - markPrice) * position.quantity * contractMult;

    const takerRate = spec?.takerCommissionRate ?? 0.0005;
    const entryNotional = Math.abs(position.quantity * contractMult * position.entryPrice);
    const estimatedEntryCostUsdt =
      (position.entryCommissionPaid ?? entryNotional * takerRate) +
      (position.entrySpreadCostEst ?? entryNotional * 0.0001);

    const closeCost = estimateRealCloseCost({
      direction: position.direction,
      remainingNotional,
      takerCommissionRate: takerRate,
      book,
      fundingRate: spec?.fundingRate,
      nextFundingTime: spec?.nextFundingTime,
      adaptiveSlippageBps: input.adaptiveSlippageBps ?? position.entrySlippageBps ?? 1.0,
      now,
    });

    const netUnrealizedPnl = grossUnrealizedPnl - estimatedEntryCostUsdt - closeCost.totalCloseCostUsdt;

    // Update running Peak Gross & Peak Net PnL cleanly
    const prevPeakGross = position.peakGrossPnl ?? -Infinity;
    const prevPeakNet = position.peakNetPnl ?? -Infinity;
    const peakGrossPnl = Math.max(prevPeakGross, grossUnrealizedPnl, 0);
    const peakNetPnl = Math.max(prevPeakNet, netUnrealizedPnl, 0);
    position.peakGrossPnl = Number(peakGrossPnl.toFixed(6));
    position.peakNetPnl = Number(peakNetPnl.toFixed(6));

    const drawdownFromPeakUsdt = Math.max(0, peakNetPnl - netUnrealizedPnl);
    const drawdownFromPeakPct = peakNetPnl > 0 ? (drawdownFromPeakUsdt / peakNetPnl) * 100 : 0;

    // Risk unit (R) based on initial/current SL or fallback 0.45%
    const slDist = position.stopLossPrice
      ? Math.abs(position.entryPrice - position.stopLossPrice)
      : position.entryPrice * 0.0045;
    const riskUnitUsdt = Math.max(0.01, slDist * position.quantity * contractMult);
    const currentR = netUnrealizedPnl / riskUnitUsdt;

    const excursionPct =
      position.entryPrice > 0
        ? position.direction === 'LONG'
          ? ((markPrice - position.entryPrice) / position.entryPrice) * 100
          : ((position.entryPrice - markPrice) / position.entryPrice) * 100
        : 0;
    const mfePct = Math.max(position.mfePct ?? 0, excursionPct);
    const maePct = Math.min(position.maePct ?? 0, excursionPct);
    position.mfePct = mfePct;
    position.maePct = maePct;

    // Track baseline spread for spread-spike protection
    const currentSpreadBps = book && book.synced ? book.spreadBps : orderflow.spreadBps;
    const prevBaseSpread = this.normalSpreadBySymbol.get(position.symbol) ?? Math.max(1.0, currentSpreadBps);
    const normalSpreadBps =
      currentSpreadBps > 0 && currentSpreadBps <= prevBaseSpread * 2.5
        ? Number((0.2 * currentSpreadBps + 0.8 * prevBaseSpread).toFixed(3))
        : prevBaseSpread;
    this.normalSpreadBySymbol.set(position.symbol, normalSpreadBps);

    const spreadSpikeDetected =
      currentSpreadBps > Math.max(normalSpreadBps * 3.0, 12.0) || closeCost.totalCloseCostBps > 35;

    // Multi-signal Reversal Evidence Collection
    const reversalSignals: string[] = [];
    let weightedEvidenceScore = 0;

    const closed1m = input.candles1m.filter((c) => c.isClosed);
    const last1m = closed1m[closed1m.length - 1];
    const prev1m = closed1m[closed1m.length - 2];
    const atr1m =
      liquidityMap?.atr1m && liquidityMap.atr1m > 0
        ? liquidityMap.atr1m
        : position.entryPrice * 0.003;
    const atrPct = position.entryPrice > 0 ? (atr1m / position.entryPrice) * 100 : 0.3;

    // 1. Trade Flow / Volume Delta / Aggressive Buy-Sell reversal
    const adverseTradeDelta =
      position.direction === 'LONG'
        ? orderflow.tradeImbalance < -0.25 && orderflow.volumeDelta < 0
        : orderflow.tradeImbalance > 0.25 && orderflow.volumeDelta > 0;
    if (adverseTradeDelta) {
      reversalSignals.push('ADVERSE_TRADE_FLOW');
      weightedEvidenceScore += Math.min(1.4, Math.abs(orderflow.tradeImbalance) * 2.0);
    }

    // 2. Order Book Imbalance shift against position
    const adverseBookImbalance =
      position.direction === 'LONG'
        ? orderflow.orderbookImbalanceL5 < -0.28 && orderflow.orderbookImbalanceL20 < -0.18
        : orderflow.orderbookImbalanceL5 > 0.28 && orderflow.orderbookImbalanceL20 > 0.18;
    if (adverseBookImbalance) {
      reversalSignals.push('ADVERSE_ORDERBOOK_IMBALANCE');
      weightedEvidenceScore += 1.05;
    }

    // 3. Directional Absorption against position
    const opposingAbsorption =
      (position.direction === 'LONG' &&
        orderflow.absorptionBias === 'BEARISH_ABSORPTION' &&
        orderflow.absorptionScore >= 0.35) ||
      (position.direction === 'SHORT' &&
        orderflow.absorptionBias === 'BULLISH_ABSORPTION' &&
        orderflow.absorptionScore >= 0.35);
    if (opposingAbsorption) {
      reversalSignals.push('OPPOSING_ABSORPTION');
      weightedEvidenceScore += 1.25;
    }

    // 4. Sudden Liquidity Removal (support vanishing under LONG or resistance pulled against SHORT)
    if (orderflow.suddenLiquidityRemoval) {
      const supportingSidePulled =
        (position.direction === 'LONG' && orderflow.orderbookImbalanceL5 < -0.1) ||
        (position.direction === 'SHORT' && orderflow.orderbookImbalanceL5 > 0.1);
      if (supportingSidePulled) {
        reversalSignals.push('SUDDEN_LIQUIDITY_REMOVAL');
        weightedEvidenceScore += 1.1;
      }
    }

    // 5. Candle Body/Wick Rejection & Price Rejection against position
    let adverseWickRejection = false;
    if (last1m) {
      const range = Math.max(1e-9, last1m.high - last1m.low);
      const upperWickRatio = (last1m.high - Math.max(last1m.open, last1m.close)) / range;
      const lowerWickRatio = (Math.min(last1m.open, last1m.close) - last1m.low) / range;
      if (
        (position.direction === 'LONG' &&
          upperWickRatio >= 0.45 &&
          last1m.close < last1m.open &&
          last1m.high - Math.max(last1m.open, last1m.close) >= atr1m * 0.45) ||
        (position.direction === 'SHORT' &&
          lowerWickRatio >= 0.45 &&
          last1m.close > last1m.open &&
          Math.min(last1m.open, last1m.close) - last1m.low >= atr1m * 0.45)
      ) {
        adverseWickRejection = true;
        reversalSignals.push('WICK_PRICE_REJECTION');
        weightedEvidenceScore += 1.0;
      }
    }

    // 6. Micro Structure CHOCH / BOS against position on recent 1m bars
    if (closed1m.length >= 6 && last1m) {
      const lookback = closed1m.slice(-6, -1);
      const recentSwingLow = Math.min(...lookback.map((c) => c.low));
      const recentSwingHigh = Math.max(...lookback.map((c) => c.high));
      const brokeStructure =
        (position.direction === 'LONG' && last1m.close < recentSwingLow) ||
        (position.direction === 'SHORT' && last1m.close > recentSwingHigh);
      if (brokeStructure) {
        reversalSignals.push('MICRO_CHOCH_BREAK');
        weightedEvidenceScore += 1.3;
      }
    }

    // 7. Momentum Decay (shrinking thrust + opposing close follow-through)
    if (last1m && prev1m) {
      const prevBody = Math.abs(prev1m.close - prev1m.open);
      const lastBody = Math.abs(last1m.close - last1m.open);
      const prevInFavor =
        position.direction === 'LONG' ? prev1m.close > prev1m.open : prev1m.close < prev1m.open;
      const lastOpposing =
        position.direction === 'LONG' ? last1m.close < last1m.open : last1m.close > last1m.open;
      const volumeFade = prev1m.volume > 0 && last1m.volume < prev1m.volume * 0.72;
      if ((prevInFavor && lastOpposing && lastBody > prevBody * 0.75) || (adverseWickRejection && volumeFade)) {
        reversalSignals.push('MOMENTUM_DECAY');
        weightedEvidenceScore += 0.8;
      }
    }

    // 8. Short-Timeframe (5m / 15m) & VWAP Alignment Loss
    const shortTrend5m = detectShortTermTrend(input.candles5m);
    const trend15m = liquidityMap?.trend15m ?? 'NEUTRAL';
    const shortTfOpposed =
      (position.direction === 'LONG' && (shortTrend5m === 'BEARISH' || trend15m === 'BEARISH')) ||
      (position.direction === 'SHORT' && (shortTrend5m === 'BULLISH' || trend15m === 'BULLISH'));
    if (shortTfOpposed) {
      reversalSignals.push('SHORT_TF_ALIGNMENT_LOST');
      weightedEvidenceScore += 0.9;
    }

    if (liquidityMap && liquidityMap.vwap > 0) {
      const crossedVwapWrongSide =
        (position.direction === 'LONG' && markPrice < liquidityMap.vwap - atr1m * 0.35) ||
        (position.direction === 'SHORT' && markPrice > liquidityMap.vwap + atr1m * 0.35);
      if (crossedVwapWrongSide && (adverseTradeDelta || shortTfOpposed)) {
        reversalSignals.push('VWAP_REJECTION');
        weightedEvidenceScore += 0.85;
      }
    }

    // Calibrated Reversal Probability via logistic curve centered around 2.8 weighted score
    const reversalProbability = Number(sigmoid((weightedEvidenceScore - 2.65) * 1.15).toFixed(4));
    const reversalEvidenceCount = reversalSignals.length;

    let riskLevel: PositionRiskLevel = 'LOW';
    if (reversalEvidenceCount >= 5 || reversalProbability >= 0.82) {
      riskLevel = 'CRITICAL';
    } else if (reversalEvidenceCount >= 3 && reversalProbability >= 0.65) {
      riskLevel = 'HIGH';
    } else if (reversalEvidenceCount >= 2 || reversalProbability >= 0.45) {
      riskLevel = 'MEDIUM';
    }

    // Dynamic Trailing Protection & Peak Net Profit Locking
    const roundTripCostEstimate = estimatedEntryCostUsdt + closeCost.totalCloseCostUsdt;
    const activationFloorUsdt = Math.max(roundTripCostEstimate * 2.2, riskUnitUsdt * 0.75);
    const trailingProtectedActive = peakNetPnl >= activationFloorUsdt;

    let trailingFloorNetPnl: number | null = position.trailingFloorNetPnl ?? null;
    if (trailingProtectedActive) {
      // Base retention ratio grows as peak R expands and adapts to ATR volatility + trend + reversal signals
      let lockRatio = currentR >= 1.5 || peakNetPnl >= riskUnitUsdt * 1.5 ? 0.68 : 0.55;
      if (liquidityMap?.regime === 'HIGH_VOLATILITY' || atrPct > 0.55) {
        lockRatio -= 0.08; // Give more volatility breathing room before cutting winner
      }
      if (reversalEvidenceCount >= 2) {
        lockRatio += 0.12; // Tighten lock when reversal clues stack up
      }
      if (shortTfOpposed) {
        lockRatio += 0.05;
      }
      lockRatio = Math.max(0.45, Math.min(0.84, lockRatio));
      const candidateFloor = Number((peakNetPnl * lockRatio).toFixed(6));
      trailingFloorNetPnl =
        trailingFloorNetPnl !== null ? Math.max(trailingFloorNetPnl, candidateFloor) : candidateFloor;
      position.trailingFloorNetPnl = trailingFloorNetPnl;
    }

    const trailingStopHit =
      trailingProtectedActive &&
      trailingFloorNetPnl !== null &&
      netUnrealizedPnl <= trailingFloorNetPnl;

    // Noise Guard: NEVER exit on 1 opposing candle or single minor clue when trailing is not hit!
    let action: PositionManagementAction = 'HOLD';
    let closeFraction = 0;
    let suggestedStopPrice: number | null = null;
    let suggestedTpPrice: number | null = null;
    let deferDueToSpreadSpike = false;
    let reason = 'Thesis intact; holding position.';

    const tickSizeStr = spec?.tickSizeStr ?? '0.0001';
    const currentSl = position.stopLossPrice;

    const proposeTightenedStop = (targetPrice: number): number | null => {
      const rounded = roundToTick(targetPrice, tickSizeStr, 'nearest');
      if (position.direction === 'LONG') {
        if (rounded >= markPrice) return null;
        if (currentSl && rounded <= currentSl) return null;
        return rounded;
      }
      if (rounded <= markPrice) return null;
      if (currentSl && rounded >= currentSl) return null;
      return rounded;
    };

    if (trailingStopHit) {
      if (spreadSpikeDetected && netUnrealizedPnl > 0 && riskLevel !== 'CRITICAL') {
        deferDueToSpreadSpike = true;
        action = 'TIGHTEN_SL';
        suggestedStopPrice = proposeTightenedStop(
          position.direction === 'LONG' ? markPrice - atr1m * 0.45 : markPrice + atr1m * 0.45
        );
        reason = `Trailing protection triggered (Net ${netUnrealizedPnl.toFixed(4)} <= floor ${trailingFloorNetPnl?.toFixed(4)}), but spread spike (${currentSpreadBps.toFixed(1)} bps) deferred market exit to tight SL.`;
      } else {
        action = 'PROFIT_PROTECT';
        closeFraction = reversalEvidenceCount >= 2 || position.tp1Filled ? 1.0 : 0.5;
        reason = `Dynamic trailing profit protection triggered: Net PnL ${netUnrealizedPnl.toFixed(4)} fell below locked floor ${trailingFloorNetPnl?.toFixed(4)} from peak ${peakNetPnl.toFixed(4)}.`;
      }
    } else if (riskLevel === 'CRITICAL' && reversalEvidenceCount >= 5) {
      action = 'FULL_EXIT';
      closeFraction = 1.0;
      reason = `CRITICAL reversal (${reversalSignals.join(', ')}, p=${(reversalProbability * 100).toFixed(0)}%); closing remaining position.`;
    } else if (riskLevel === 'HIGH' && reversalEvidenceCount >= 3) {
      if (spreadSpikeDetected) {
        deferDueToSpreadSpike = true;
        action = 'TIGHTEN_SL';
        suggestedStopPrice = proposeTightenedStop(
          position.direction === 'LONG'
            ? Math.max(position.entryPrice, markPrice - atr1m * 0.55)
            : Math.min(position.entryPrice, markPrice + atr1m * 0.55)
        );
        reason = `HIGH reversal risk (${reversalSignals.join(', ')}) detected; market exit deferred due to spread spike (${currentSpreadBps.toFixed(1)} bps), tightening SL.`;
      } else if (position.tp1Filled || netUnrealizedPnl < 0) {
        action = 'FULL_EXIT';
        closeFraction = 1.0;
        reason = `HIGH multi-signal reversal (${reversalSignals.join(', ')}, p=${(reversalProbability * 100).toFixed(0)}%); exiting full remaining size.`;
      } else {
        action = 'PARTIAL_EXIT';
        closeFraction = 0.5;
        suggestedStopPrice = proposeTightenedStop(
          position.direction === 'LONG'
            ? Math.max(position.entryPrice, markPrice - atr1m * 0.65)
            : Math.min(position.entryPrice, markPrice + atr1m * 0.65)
        );
        reason = `HIGH multi-signal reversal (${reversalSignals.join(', ')}); trimming 50% and tightening SL.`;
      }
    } else if (riskLevel === 'MEDIUM' && reversalEvidenceCount >= 2 && currentR >= 0.45) {
      // Tighten SL toward breakeven + fees or lock partial buffer without prematurely closing
      const beOffset = position.entryPrice * (takerRate * 2.2);
      const tighterTarget =
        position.direction === 'LONG'
          ? Math.max(position.entryPrice + beOffset, markPrice - atr1m * 0.9)
          : Math.min(position.entryPrice - beOffset, markPrice + atr1m * 0.9);
      const tightened = proposeTightenedStop(tighterTarget);
      if (tightened !== null) {
        action = 'TIGHTEN_SL';
        suggestedStopPrice = tightened;
        reason = `MEDIUM warning (${reversalSignals.join(', ')}); tightening SL to ${tightened} while avoiding premature exit.`;
      }
      if (liquidityMap?.levels.length) {
        const opp = liquidityMap.levels.find((l) =>
          position.direction === 'LONG'
            ? l.price > markPrice && l.price < (position.takeProfit2Price ?? Infinity)
            : l.price < markPrice && l.price > (position.takeProfit2Price ?? 0)
        );
        if (opp) suggestedTpPrice = roundToTick(opp.price, tickSizeStr, 'nearest');
      }
    }

    const evaluation: PositionIntelligenceEvaluation = {
      symbol: position.symbol,
      evaluatedAt: now,
      markPrice,
      grossUnrealizedPnl: Number(grossUnrealizedPnl.toFixed(6)),
      estimatedEntryCostUsdt: Number(estimatedEntryCostUsdt.toFixed(6)),
      estimatedCloseCostUsdt: Number(closeCost.totalCloseCostUsdt.toFixed(6)),
      estimatedCloseCostBps: Number(closeCost.totalCloseCostBps.toFixed(3)),
      netUnrealizedPnl: Number(netUnrealizedPnl.toFixed(6)),
      peakGrossPnl: Number(peakGrossPnl.toFixed(6)),
      peakNetPnl: Number(peakNetPnl.toFixed(6)),
      drawdownFromPeakUsdt: Number(drawdownFromPeakUsdt.toFixed(6)),
      drawdownFromPeakPct: Number(drawdownFromPeakPct.toFixed(2)),
      trailingProtectedActive,
      trailingFloorNetPnl,
      currentR: Number(currentR.toFixed(3)),
      mfePct: Number(mfePct.toFixed(4)),
      maePct: Number(maePct.toFixed(4)),
      reversalEvidenceCount,
      reversalSignals,
      reversalProbability,
      riskLevel,
      action,
      closeFraction,
      suggestedStopPrice,
      suggestedTpPrice,
      deferDueToSpreadSpike,
      reason,
    };

    position.lastIntelAt = now;
    position.lastIntelEval = evaluation;
    return evaluation;
  }
}
