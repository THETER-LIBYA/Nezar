import {
  estimateIsolatedLiquidationPrice,
  floorToStep,
  getBracketForNotional,
  getContractMultiplier,
  validateOrderFilters,
} from '../binance/filters';
import { estimateWalkImpactBps } from '../strategy/orderflow';
import type {
  AccountSnapshot,
  ContractSpec,
  EngineSettings,
  OpenPositionState,
  OrderBookSnapshot,
  RiskEvaluation,
  SignalCandidate,
} from '../types';

export interface RiskContext {
  account: AccountSnapshot;
  settings: EngineSettings;
  openPositions: OpenPositionState[];
  dailyRealizedPnl: number;
  consecutiveLosses: number;
  lastLossAt: number;
  lastMarketUpdateAt: number;
  userStreamConnected: boolean;
  hasActiveOrderForSymbol: boolean;
  adaptiveSlippageBps?: number;
}

export class ExecutionCostCalibrator {
  private readonly slippageEmaBps = new Map<string, number>();

  public recordSlippage(symbol: string, expectedPrice: number, actualFillPrice: number): number {
    if (expectedPrice <= 0 || actualFillPrice <= 0) return this.getExpectedSlippageBps(symbol);
    const realizedBps = Math.min(25, Math.max(0.2, Math.abs((actualFillPrice - expectedPrice) / expectedPrice) * 10000));
    const prev = this.slippageEmaBps.get(symbol) ?? 1.0;
    const next = Number((0.25 * realizedBps + 0.75 * prev).toFixed(3));
    this.slippageEmaBps.set(symbol, next);
    return next;
  }

  public getExpectedSlippageBps(symbol: string): number {
    return this.slippageEmaBps.get(symbol) ?? 1.0;
  }
}

export function estimateRealCloseCost(params: {
  direction: 'LONG' | 'SHORT';
  remainingNotional: number;
  takerCommissionRate: number;
  book: OrderBookSnapshot | null;
  fundingRate?: number;
  nextFundingTime?: number;
  adaptiveSlippageBps?: number;
  now?: number;
}): {
  exitFee: number;
  halfSpreadCost: number;
  walkImpactCost: number;
  slippageDriftCost: number;
  fundingCost: number;
  totalCloseCostUsdt: number;
  totalCloseCostBps: number;
} {
  const { remainingNotional, takerCommissionRate, book, direction } = params;
  if (remainingNotional <= 0) {
    return {
      exitFee: 0,
      halfSpreadCost: 0,
      walkImpactCost: 0,
      slippageDriftCost: 0,
      fundingCost: 0,
      totalCloseCostUsdt: 0,
      totalCloseCostBps: 0,
    };
  }
  const now = params.now ?? Date.now();
  const exitFee = remainingNotional * takerCommissionRate;
  const spreadBps = book && book.synced ? Math.max(0, book.spreadBps) : 2.0;
  const halfSpreadCost = remainingNotional * (spreadBps / 2 / 10000);

  let incrementalImpactBps = 0.5;
  if (book && book.synced && book.midPrice > 0) {
    // Closing LONG sells into bids; closing SHORT buys into asks
    const exitSideBook = direction === 'LONG' ? book.bids : book.asks;
    const rawWalkBps = estimateWalkImpactBps(exitSideBook, book.midPrice, remainingNotional);
    incrementalImpactBps = Math.max(0, rawWalkBps - spreadBps / 2);
  }
  const walkImpactCost = remainingNotional * (incrementalImpactBps / 10000);
  const slippageDriftCost = remainingNotional * ((params.adaptiveSlippageBps ?? 1.0) / 10000);

  let fundingCost = 0;
  if (params.nextFundingTime && params.nextFundingTime > 0 && params.nextFundingTime - now <= 15 * 60_000) {
    const rate = params.fundingRate ?? 0;
    const pays = (direction === 'LONG' && rate > 0) || (direction === 'SHORT' && rate < 0);
    if (pays) fundingCost = remainingNotional * Math.abs(rate);
  }

  const totalCloseCostUsdt = exitFee + halfSpreadCost + walkImpactCost + slippageDriftCost + fundingCost;
  const totalCloseCostBps = (totalCloseCostUsdt / remainingNotional) * 10000;
  return {
    exitFee,
    halfSpreadCost,
    walkImpactCost,
    slippageDriftCost,
    fundingCost,
    totalCloseCostUsdt,
    totalCloseCostBps,
  };
}

export function evaluateRiskAndCosts(
  signal: SignalCandidate,
  spec: ContractSpec,
  book: OrderBookSnapshot | null,
  ctx: RiskContext
): RiskEvaluation {
  const reject = (reason: string): RiskEvaluation => ({
    approved: false,
    rejectionReason: reason,
    symbol: signal.symbol,
    direction: signal.direction,
    leverage: 1,
    marginType: 'ISOLATED',
    quantity: 0,
    tp1Quantity: 0,
    tp2Quantity: 0,
    positionNotional: 0,
    initialMargin: 0,
    maintenanceMargin: 0,
    liquidationPrice: 0,
    stopDistancePct: 0,
    estimatedEntryFee: 0,
    estimatedExitFee: 0,
    bidAskSpreadCost: 0,
    expectedSlippageCost: 0,
    marketImpactCost: 0,
    estimatedFundingCost: 0,
    totalEstimatedCost: 0,
    totalEstimatedCostBps: 0,
    netExpectedProfit: 0,
    netRiskReward: 0,
    riskAmountUsdt: 0,
  });

  // 1. Account & Safety Gate Checks
  if (ctx.settings.emergencyStop) {
    return reject('Emergency stop is active.');
  }
  if (!ctx.account.connected || !ctx.account.canTrade) {
    return reject('Binance account is not connected or trading permission is disabled.');
  }
  if (ctx.account.canWithdraw) {
    return reject('API key has withdrawal permission enabled; blocked by security policy.');
  }
  if (ctx.hasActiveOrderForSymbol) {
    return reject(`Active order already exists for ${signal.symbol}.`);
  }
  if (ctx.openPositions.some((p) => p.symbol === signal.symbol)) {
    return reject(`Open position already exists for ${signal.symbol}.`);
  }
  if (ctx.openPositions.length >= ctx.settings.maxOpenPositions) {
    return reject(`Maximum open positions (${ctx.settings.maxOpenPositions}) reached.`);
  }

  // Stale data protection
  const now = Date.now();
  if (
    !book ||
    !book.synced ||
    now - book.updatedAt > ctx.settings.staleDataThresholdMs ||
    now - ctx.lastMarketUpdateAt > ctx.settings.staleDataThresholdMs
  ) {
    return reject('Market data or order book is stale/unsynchronized.');
  }

  // Daily Loss Protection
  const baseEquity = Math.max(ctx.account.totalWalletBalance, 1);
  const dailyLossPct = ctx.dailyRealizedPnl < 0 ? (Math.abs(ctx.dailyRealizedPnl) / baseEquity) * 100 : 0;
  if (dailyLossPct >= ctx.settings.maxDailyLossPct) {
    return reject(`Max daily loss limit (${ctx.settings.maxDailyLossPct}%) reached.`);
  }

  // Consecutive Loss Cooldown
  if (
    ctx.consecutiveLosses >= ctx.settings.consecutiveLossLimit &&
    now - ctx.lastLossAt < ctx.settings.cooldownMinutes * 60_000
  ) {
    return reject(`Consecutive loss cooldown active (${ctx.consecutiveLosses} losses).`);
  }

  // Abnormal Volatility Protection
  const atrPct = signal.entryPrice > 0 ? (signal.atr1m / signal.entryPrice) * 100 : 0;
  if (atrPct > 1.25 || signal.marketRegime === 'LOW_LIQUIDITY') {
    return reject(`Abnormal market condition (${signal.marketRegime}, 1m ATR ${atrPct.toFixed(2)}%).`);
  }

  // ML Calibrated Probability Gate (never allow untrained heuristic scores in live execution)
  if (signal.calibratedProbability === null || !Number.isFinite(signal.calibratedProbability)) {
    return reject('No trained and calibrated ML champion model available.');
  }
  if (signal.calibratedProbability < ctx.settings.minMlProbability) {
    return reject(
      `Calibrated ML probability ${(signal.calibratedProbability * 100).toFixed(1)}% below threshold ${(ctx.settings.minMlProbability * 100).toFixed(1)}%.`
    );
  }

  // 2. Position Sizing strictly from Risk Budget & Stop Distance (NEVER Martingale, NEVER leverage-first)
  const stopDistance = Math.abs(signal.entryPrice - signal.stopPrice);
  const stopDistancePct = signal.entryPrice > 0 ? stopDistance / signal.entryPrice : 0;
  if (stopDistancePct <= 0.0005 || stopDistancePct > 0.05) {
    return reject(`Invalid stop distance ${(stopDistancePct * 100).toFixed(3)}%.`);
  }

  const riskBudgetUsdt = ctx.account.availableBalance * (ctx.settings.maxRiskPerTradePct / 100);
  if (riskBudgetUsdt <= 0) {
    return reject('Insufficient available balance for risk budget.');
  }

  // Conservative round-trip fee & slippage buffer in sizing denominator
  const entryFeeRate = spec.takerCommissionRate;
  const exitFeeRate = spec.takerCommissionRate;
  const halfSpreadRate = Math.max(0, book.spreadBps / 2) / 10000;
  const rawTargetNotional = riskBudgetUsdt / (stopDistancePct + entryFeeRate + exitFeeRate + halfSpreadRate);

  const contractMult = getContractMultiplier(spec);

  // Aggregate exposure check
  const currentExposure = ctx.openPositions.reduce(
    (s, p) => s + p.quantity * (p.contractSize ?? 1) * p.markPrice,
    0
  );
  const maxAggregateNotional = ctx.account.totalMarginBalance * (ctx.settings.maxAggregateExposurePct / 100);
  const remainingExposureRoom = Math.max(0, maxAggregateNotional - currentExposure);
  const cappedNotional = Math.min(rawTargetNotional, remainingExposureRoom);

  if (cappedNotional < spec.minNotional) {
    return reject(`Capped notional ${cappedNotional.toFixed(2)} USDT below minNotional ${spec.minNotional}.`);
  }

  // 3. Dynamic Leverage clamped by official Exchange Leverage Brackets & Policy
  const bracket = getBracketForNotional(spec.leverageBrackets, cappedNotional);
  const maxAllowedLev = Math.min(ctx.settings.maxLeveragePolicy, bracket.initialLeverage, spec.maxLeverage);
  const leverage = Math.max(1, maxAllowedLev);

  const initialMargin = cappedNotional / leverage;
  if (initialMargin > ctx.account.availableBalance * 0.92) {
    return reject('Insufficient available margin for isolated position.');
  }

  // 4. Contract Filter Validation (StepSize, MinQty, MinNotional)
  const rawQty = cappedNotional / (signal.entryPrice * contractMult);
  const filterCheck = validateOrderFilters(spec, rawQty, signal.entryPrice, true);
  if (!filterCheck.valid) {
    return reject(filterCheck.reason ?? 'Order failed exchange contract filters.');
  }

  const quantity = filterCheck.adjustedQty;
  const positionNotional = quantity * contractMult * filterCheck.adjustedPrice;
  const maintenanceMargin = positionNotional * bracket.maintMarginRatio;
  const liquidationPrice = estimateIsolatedLiquidationPrice(
    signal.direction,
    filterCheck.adjustedPrice,
    leverage,
    bracket.maintMarginRatio
  );

  // Verify stop loss triggers BEFORE liquidation price
  if (
    (signal.direction === 'LONG' && signal.stopPrice <= liquidationPrice) ||
    (signal.direction === 'SHORT' && signal.stopPrice >= liquidationPrice && liquidationPrice > 0)
  ) {
    return reject('Stop loss price sits beyond isolated liquidation price.');
  }

  // 5. Execution Cost Model (NO double-counting spread and slippage)
  const estimatedEntryFee = positionNotional * entryFeeRate;
  const estimatedExitFee = positionNotional * exitFeeRate;
  // Entry market order pays half-spread; exit SL/adaptive market pays half-spread (1.0x spread total across round trip)
  const bidAskSpreadCost = positionNotional * (halfSpreadRate * 2);

  // Depth-walk market impact BEYOND top-of-book mid (minus half-spread already counted above)
  const sideBook = signal.direction === 'LONG' ? book.asks : book.bids;
  const rawWalkImpactBps = estimateWalkImpactBps(sideBook, book.midPrice, positionNotional);
  const incrementalImpactBps = Math.max(0, rawWalkImpactBps - book.spreadBps / 2);
  const marketImpactCost = positionNotional * (incrementalImpactBps / 10000);
  const expectedSlippageCost = positionNotional * ((ctx.adaptiveSlippageBps ?? 1.0) / 10000);

  // Funding cost if within 15 minutes of next funding settlement and paying side
  let estimatedFundingCost = 0;
  if (spec.nextFundingTime > 0 && spec.nextFundingTime - now <= 15 * 60_000) {
    const paysFunding =
      (signal.direction === 'LONG' && spec.fundingRate > 0) ||
      (signal.direction === 'SHORT' && spec.fundingRate < 0);
    if (paysFunding) {
      estimatedFundingCost = positionNotional * Math.abs(spec.fundingRate);
    }
  }

  const totalEstimatedCost =
    estimatedEntryFee +
    estimatedExitFee +
    bidAskSpreadCost +
    marketImpactCost +
    expectedSlippageCost +
    estimatedFundingCost;
  const totalEstimatedCostBps = (totalEstimatedCost / positionNotional) * 10000;

  // 6. Net Expected Reward & R:R after ALL costs
  const rewardPct = Math.abs(signal.tp2Price - filterCheck.adjustedPrice) / filterCheck.adjustedPrice;
  const grossExpectedProfit = positionNotional * rewardPct;
  const grossRiskLoss = positionNotional * stopDistancePct;
  const netExpectedProfit = grossExpectedProfit - totalEstimatedCost;
  const netLossAtStop = grossRiskLoss + totalEstimatedCost;

  // Hard ceiling: net worst-case loss including fees/slippage must stay within risk budget tolerance (1.2x)
  const maxAllowedNetRisk = Math.max(riskBudgetUsdt * 1.2, spec.minNotional * 0.02);
  if (netLossAtStop > maxAllowedNetRisk) {
    return reject(
      `Net post-cost risk ${netLossAtStop.toFixed(3)} USDT exceeds risk budget limit ${maxAllowedNetRisk.toFixed(3)} USDT.`
    );
  }

  const netRiskReward = netLossAtStop > 0 ? netExpectedProfit / netLossAtStop : 0;

  if (netExpectedProfit <= 0 || netRiskReward < ctx.settings.minNetRr) {
    return reject(
      `Net post-cost R:R ${netRiskReward.toFixed(2)} below minimum ${ctx.settings.minNetRr} (cost ${totalEstimatedCostBps.toFixed(1)} bps).`
    );
  }

  // 7. Split into 2 legs if contract minQty & minNotional permit
  const stepStr = String(spec.marketStepSize > 0 ? spec.marketStepSize : spec.stepSizeStr);
  const halfQty = floorToStep(quantity * 0.5, stepStr);
  const remQty = floorToStep(quantity - halfQty, stepStr);
  const canSplit =
    halfQty >= spec.minQty &&
    remQty >= spec.minQty &&
    halfQty * contractMult * filterCheck.adjustedPrice >= spec.minNotional &&
    remQty * contractMult * filterCheck.adjustedPrice >= spec.minNotional;

  return {
    approved: true,
    symbol: signal.symbol,
    direction: signal.direction,
    leverage,
    marginType: 'ISOLATED',
    quantity,
    tp1Quantity: canSplit ? halfQty : 0,
    tp2Quantity: canSplit ? remQty : quantity,
    positionNotional,
    initialMargin,
    maintenanceMargin,
    liquidationPrice,
    stopDistancePct,
    estimatedEntryFee,
    estimatedExitFee,
    bidAskSpreadCost,
    expectedSlippageCost,
    marketImpactCost,
    estimatedFundingCost,
    totalEstimatedCost,
    totalEstimatedCostBps,
    netExpectedProfit,
    netRiskReward,
    riskAmountUsdt: netLossAtStop,
  };
}
