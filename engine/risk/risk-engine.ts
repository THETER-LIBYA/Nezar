import {
  estimateIsolatedLiquidationPrice,
  floorToStep,
  getBracketForNotional,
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

  // Aggregate exposure check
  const currentExposure = ctx.openPositions.reduce((s, p) => s + p.quantity * p.markPrice, 0);
  const maxAggregateNotional = ctx.account.totalMarginBalance * (ctx.settings.maxAggregateExposurePct / 100);
  const remainingExposureRoom = Math.max(0, maxAggregateNotional - currentExposure);
  const cappedNotional = Math.min(rawTargetNotional, remainingExposureRoom);

  if (cappedNotional < spec.minNotional) {
    return reject(`Capped notional ${cappedNotional.toFixed(2)} USDT below minNotional ${spec.minNotional}.`);
  }

  // 3. Dynamic Leverage clamped by official Binance Leverage Brackets & Policy
  const bracket = getBracketForNotional(spec.leverageBrackets, cappedNotional);
  const maxAllowedLev = Math.min(ctx.settings.maxLeveragePolicy, bracket.initialLeverage, spec.maxLeverage);
  const leverage = Math.max(1, maxAllowedLev);

  const initialMargin = cappedNotional / leverage;
  if (initialMargin > ctx.account.availableBalance * 0.92) {
    return reject('Insufficient available margin for isolated position.');
  }

  // 4. Contract Filter Validation (StepSize, MinQty, MinNotional)
  const rawQty = cappedNotional / signal.entryPrice;
  const filterCheck = validateOrderFilters(spec, rawQty, signal.entryPrice, true);
  if (!filterCheck.valid) {
    return reject(filterCheck.reason ?? 'Order failed Binance contract filters.');
  }

  const quantity = filterCheck.adjustedQty;
  const positionNotional = quantity * filterCheck.adjustedPrice;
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
  // Half-spread incurred on market crossing entry; exit TP limit avoids spread, SL pays half-spread
  const bidAskSpreadCost = positionNotional * halfSpreadRate;

  // Depth-walk market impact BEYOND top-of-book mid (minus half-spread already counted above)
  const sideBook = signal.direction === 'LONG' ? book.asks : book.bids;
  const rawWalkImpactBps = estimateWalkImpactBps(sideBook, book.midPrice, positionNotional);
  const incrementalImpactBps = Math.max(0, rawWalkImpactBps - book.spreadBps / 2);
  const marketImpactCost = positionNotional * (incrementalImpactBps / 10000);
  const expectedSlippageCost = positionNotional * 0.0001; // 1 bps latency drift buffer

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
    halfQty * filterCheck.adjustedPrice >= spec.minNotional &&
    remQty * filterCheck.adjustedPrice >= spec.minNotional;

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
