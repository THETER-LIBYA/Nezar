import { CANONICAL_ENGINE_SETTINGS, resolveCanonicalSettings } from '../config/defaults';
import { floorToStep, roundToTick } from '../binance/filters';
import { PositionIntelligenceManager } from '../execution/position-intelligence';
import { vectorToArray } from '../ml/features';
import { GradientBoostedClassifier } from '../ml/gbdt';
import { computeClassificationMetrics, type ClassificationReport } from '../ml/metrics';
import {
  buildLabeledSamplesFromCandles,
  runWalkForwardTraining,
  type TrainingSegmentMetrics,
} from '../ml/trainer';
import { estimateRealCloseCost, evaluateRiskAndCosts, ExecutionCostCalibrator } from '../risk/risk-engine';
import { buildLiquidityMap } from '../strategy/liquidity-mapper';
import { evaluateStrategies, shouldTriggerTimeStop } from '../strategy/strategies';
import type {
  AccountSnapshot,
  Candle,
  ContractSpec,
  Direction,
  EngineSettings,
  MarketRegime,
  OpenPositionState,
  OrderBookSnapshot,
  OrderFlowMetrics,
  StrategyType,
} from '../types';

export interface BacktestTradeRecord {
  symbol: string;
  strategy: StrategyType;
  direction: Direction;
  marketRegime?: MarketRegime;
  entryTime: number;
  exitTime: number;
  durationSec: number;
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  grossPnl: number;
  feesPaid: number;
  slippageAndSpreadCost: number;
  fundingPaid: number;
  netPnl: number;
  realizedR: number;
  peakNetPnl: number;
  leftOnTablePnl: number;
  exitReason: string;
  adaptiveActionTriggered: boolean;
  profitProtectTriggered: boolean;
  mlProbability: number | null;
}

export interface SegmentSummary {
  trades: number;
  wins: number;
  winRate: number;
  netPnl: number;
  profitFactor: number;
  avgR: number;
}

export interface HistoricalBacktestReport {
  symbol: string;
  periodStart: number;
  periodEnd: number;
  candlesEvaluated: number;
  initialEquity: number;
  finalEquity: number;
  netPnlUsdt: number;
  returnPct: number;
  totalTrades: number;
  winRate: number;
  profitFactor: number;
  expectancyUsdt: number;
  avgWinUsdt: number;
  avgLossUsdt: number;
  avgDurationSec: number;
  timeStopCount: number;
  avgR: number;
  maxDrawdownPct: number;
  totalFeesPaid: number;
  totalSlippageAndSpreadCost: number;
  totalFundingPaid: number;
  earlyExitsCount: number;
  profitProtectionsCount: number;
  dataFidelity: 'HISTORICAL_CANDLE_PROXY';
  segments: {
    LONG: SegmentSummary;
    SHORT: SegmentSummary;
    MOMENTUM_HARVEST: SegmentSummary;
    LIQUIDITY_REVERSAL: SegmentSummary;
  };
  regimeSegments: Record<string, SegmentSummary>;
  trades: BacktestTradeRecord[];
}

export interface PaperReplayWalkForwardReport {
  symbol: string;
  trainSamplesCount: number;
  promotedModelVersion: string;
  trainingOosMetrics: ClassificationReport;
  trainingSegments: TrainingSegmentMetrics;
  oosBacktestWithIntel: HistoricalBacktestReport;
  oosBacktestBaselineStatic: HistoricalBacktestReport;
}

export function createBacktestContractSpec(symbol: string, refPrice: number): ContractSpec {
  const tickSize = refPrice >= 1000 ? 0.1 : refPrice >= 10 ? 0.01 : 0.0001;
  return {
    symbol,
    baseAsset: symbol.replace('USDT', ''),
    quoteAsset: 'USDT',
    contractType: 'PERPETUAL',
    status: 'TRADING',
    pricePrecision: 4,
    quantityPrecision: 3,
    tickSize,
    tickSizeStr: String(tickSize),
    stepSize: 0.001,
    stepSizeStr: '0.001',
    minQty: 0.001,
    maxQty: 1_000_000,
    marketStepSize: 0.001,
    marketMinQty: 0.001,
    minNotional: 5,
    makerCommissionRate: 0.0002,
    takerCommissionRate: 0.0005,
    leverageBrackets: [
      { bracket: 1, initialLeverage: 20, notionalCap: 100_000, notionalFloor: 0, maintMarginRatio: 0.005, cum: 0 },
    ],
    maxLeverage: 20,
    fundingRate: 0.0001,
    nextFundingTime: 0,
    updatedAt: 0,
  };
}

function buildSimulatedBook(symbol: string, midPrice: number, spreadBps: number, ts: number): OrderBookSnapshot {
  const halfFrac = spreadBps / 2 / 10000;
  const bestBid = midPrice * (1 - halfFrac);
  const bestAsk = midPrice * (1 + halfFrac);
  const depthNotionalPerLevel = 45_000;
  const qty = midPrice > 0 ? depthNotionalPerLevel / midPrice : 1;
  return {
    symbol,
    lastUpdateId: Math.floor(ts / 1000),
    synced: true,
    bids: [
      { price: bestBid, qty },
      { price: bestBid * 0.9997, qty: qty * 1.4 },
      { price: bestBid * 0.9993, qty: qty * 1.8 },
      { price: bestBid * 0.9988, qty: qty * 2.2 },
      { price: bestBid * 0.9982, qty: qty * 2.5 },
    ],
    asks: [
      { price: bestAsk, qty },
      { price: bestAsk * 1.0003, qty: qty * 1.4 },
      { price: bestAsk * 1.0007, qty: qty * 1.8 },
      { price: bestAsk * 1.0012, qty: qty * 2.2 },
      { price: bestAsk * 1.0018, qty: qty * 2.5 },
    ],
    bestBid,
    bestAsk,
    midPrice,
    spreadBps,
    updatedAt: ts,
  };
}

function buildBarProxyOrderflow(symbol: string, bar: Candle, spreadBps: number): OrderFlowMetrics {
  const takerRatio = bar.volume > 0 ? (2 * bar.takerBuyBaseVolume - bar.volume) / bar.volume : 0;
  const bodyPct = bar.close > 0 ? Math.abs(bar.close - bar.open) / bar.close : 0;
  const absorptionScore =
    Math.abs(takerRatio) > 0.2 && bodyPct < 0.0016
      ? Number(Math.min(1, Math.abs(takerRatio) * 1.15).toFixed(3))
      : 0;
  const absorptionBias =
    absorptionScore >= 0.35
      ? takerRatio < 0 && bar.close >= bar.open
        ? 'BULLISH_ABSORPTION'
        : takerRatio > 0 && bar.close <= bar.open
          ? 'BEARISH_ABSORPTION'
          : 'NONE'
      : 'NONE';

  return {
    symbol,
    windowMs: 60_000,
    dataSource: 'HISTORICAL_CANDLE_PROXY',
    aggressiveBuyVolume: bar.takerBuyQuoteVolume,
    aggressiveSellVolume: Math.max(0, bar.quoteVolume - bar.takerBuyQuoteVolume),
    volumeDelta: 2 * bar.takerBuyQuoteVolume - bar.quoteVolume,
    tradeImbalance: takerRatio,
    spreadBps,
    // Historical klines contain zero L2 orderbook data; never fabricate L2 depth or imbalance
    orderbookImbalanceL5: 0,
    orderbookImbalanceL20: 0,
    bidDepthNotional: 0,
    askDepthNotional: 0,
    depthChangeRatio: 0,
    bidWalls: [],
    askWalls: [],
    suddenLiquidityRemoval: false,
    largeTradesCount: Math.abs(takerRatio) > 0.45 ? 1 : 0,
    absorptionScore,
    absorptionBias,
    marketImpactBpsPer10k: 0,
    priceResponseRatio: 0,
    capturedAt: bar.closeTime,
  };
}

function summarizeSegment(trades: BacktestTradeRecord[]): SegmentSummary {
  if (trades.length === 0) {
    return { trades: 0, wins: 0, winRate: 0, netPnl: 0, profitFactor: 0, avgR: 0 };
  }
  const wins = trades.filter((t) => t.netPnl > 0).length;
  const grossWin = trades.reduce((s, t) => s + Math.max(0, t.netPnl), 0);
  const grossLoss = trades.reduce((s, t) => s + Math.abs(Math.min(0, t.netPnl)), 0);
  const netPnl = trades.reduce((s, t) => s + t.netPnl, 0);
  const avgR = trades.reduce((s, t) => s + t.realizedR, 0) / trades.length;
  return {
    trades: trades.length,
    wins,
    winRate: Number((wins / trades.length).toFixed(4)),
    netPnl: Number(netPnl.toFixed(4)),
    profitFactor: grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(3)) : grossWin > 0 ? 5 : 0,
    avgR: Number(avgR.toFixed(3)),
  };
}

/**
 * Pure causal bar-by-bar Historical Backtest & Paper Replay simulator.
 * NEVER sends live orders to Binance; strictly isolates candle state to t <= bar.closeTime.
 */
export function runHistoricalBacktest(params: {
  symbol: string;
  candles1m: Candle[];
  candles5m: Candle[];
  candles15m: Candle[];
  candles1h?: Candle[];
  spec?: ContractSpec;
  settings?: Partial<EngineSettings>;
  classifier?: GradientBoostedClassifier | null;
  initialEquityUsdt?: number;
  spreadBps?: number;
  slippageBps?: number;
  useAdaptivePositionIntel?: boolean;
  partialEntryFillRatio?: number;
}): HistoricalBacktestReport {
  const closed1m = params.candles1m.filter((c) => c.isClosed);
  const initialEquity = params.initialEquityUsdt ?? 1000;
  const spreadBps = params.spreadBps ?? 1.8;
  const baseSlippageBps = params.slippageBps ?? 1.2;
  const useIntel = params.useAdaptivePositionIntel ?? true;
  const partialFillRatio = Math.max(0.2, Math.min(1.0, params.partialEntryFillRatio ?? 1.0));

  const defaultSettings: EngineSettings = resolveCanonicalSettings({
    tradingEnabled: true,
    maxOpenPositions: 1,
    staleDataThresholdMs: 10_000,
    ...params.settings,
  });

  if (closed1m.length < 70) {
    return {
      symbol: params.symbol,
      periodStart: closed1m[0]?.openTime ?? 0,
      periodEnd: closed1m[closed1m.length - 1]?.closeTime ?? 0,
      candlesEvaluated: closed1m.length,
      initialEquity,
      finalEquity: initialEquity,
      netPnlUsdt: 0,
      returnPct: 0,
      totalTrades: 0,
      winRate: 0,
      profitFactor: 0,
      expectancyUsdt: 0,
      avgWinUsdt: 0,
      avgLossUsdt: 0,
      avgDurationSec: 0,
      timeStopCount: 0,
      avgR: 0,
      maxDrawdownPct: 0,
      totalFeesPaid: 0,
      totalSlippageAndSpreadCost: 0,
      totalFundingPaid: 0,
      earlyExitsCount: 0,
      profitProtectionsCount: 0,
      dataFidelity: 'HISTORICAL_CANDLE_PROXY',
      segments: {
        LONG: summarizeSegment([]),
        SHORT: summarizeSegment([]),
        MOMENTUM_HARVEST: summarizeSegment([]),
        LIQUIDITY_REVERSAL: summarizeSegment([]),
      },
      regimeSegments: {},
      trades: [],
    };
  }

  let equity = initialEquity;
  let peakEquity = initialEquity;
  let maxDrawdownPct = 0;
  let dailyRealizedPnl = 0;
  let consecutiveLosses = 0;
  let lastLossAt = 0;
  let earlyExitsCount = 0;
  let profitProtectionsCount = 0;

  const calibrator = new ExecutionCostCalibrator();
  const intelMgr = new PositionIntelligenceManager();
  const trades: BacktestTradeRecord[] = [];

  interface SimOpenPos {
    pos: OpenPositionState;
    initialRiskUsdt: number;
    entryFee: number;
    entrySpreadAndSlipCost: number;
    partialRealizedGross: number;
    partialFees: number;
    partialSpreadAndSlip: number;
    partialExecuted: boolean;
    adaptiveActionTriggered: boolean;
    profitProtectTriggered: boolean;
  }
  let openSim: SimOpenPos | null = null;

  const origNow = Date.now;

  const closed5m = params.candles5m.filter((c) => c.isClosed);
  const closed15m = params.candles15m.filter((c) => c.isClosed);
  const closed1h = (params.candles1h ?? []).filter((c) => c.isClosed);
  let c5End = 0;
  let c15End = 0;
  let c1hEnd = 0;

  try {
    for (let i = 60; i < closed1m.length; i++) {
      const bar = closed1m[i];
      const window1m = closed1m.slice(Math.max(0, i - 70), i + 1);
      while (c5End < closed5m.length && closed5m[c5End].closeTime <= bar.closeTime) c5End++;
      while (c15End < closed15m.length && closed15m[c15End].closeTime <= bar.closeTime) c15End++;
      while (c1hEnd < closed1h.length && closed1h[c1hEnd].closeTime <= bar.closeTime) c1hEnd++;

      const c5Window = closed5m.slice(Math.max(0, c5End - 80), c5End);
      const c15Window = closed15m.slice(Math.max(0, c15End - 64), c15End);
      const c1hWindow = closed1h.slice(Math.max(0, c1hEnd - 48), c1hEnd);
      if (c5Window.length < 10 || c15Window.length < 10) continue;

      const spec = params.spec ?? createBacktestContractSpec(params.symbol, bar.close);
      const book = buildSimulatedBook(params.symbol, bar.close, spreadBps, bar.closeTime);
      const orderflow = buildBarProxyOrderflow(params.symbol, bar, spreadBps);
      const liqMap = buildLiquidityMap({
        symbol: params.symbol,
        spec,
        candles1m: window1m,
        candles5m: c5Window,
        candles15m: c15Window,
        candles1h: c1hWindow,
      });

      // 1. Manage Open Simulated Position on current bar
      if (openSim) {
        const sim = openSim;
        const pos = sim.pos;
        const sl = pos.stopLossPrice!;
        const tp1 = pos.takeProfit1Price!;
        const tp2 = pos.takeProfit2Price!;
        const barDirection = pos.direction;
        let closedNow = false;
        let exitPrice = bar.close;
        let exitReason = '';

        const closeSimulation = (finalExitPx: number, reason: string, isEarly: boolean, isProfitProtect: boolean) => {
          const halfSpreadFrac = spreadBps / 2 / 10000;
          const slipFrac = calibrator.getExpectedSlippageBps(params.symbol) / 10000;
          const isMakerExit = reason === 'TP1_TP2_FULL' || reason === 'TP2_HIT';
          const effectiveExitPx = isMakerExit
            ? finalExitPx
            : barDirection === 'LONG'
              ? finalExitPx * (1 - halfSpreadFrac - slipFrac)
              : finalExitPx * (1 + halfSpreadFrac + slipFrac);

          const remGross =
            barDirection === 'LONG'
              ? (effectiveExitPx - pos.entryPrice) * pos.quantity
              : (pos.entryPrice - effectiveExitPx) * pos.quantity;
          const exitFee = Math.abs(pos.quantity * effectiveExitPx) * (isMakerExit ? spec.makerCommissionRate : spec.takerCommissionRate);
          const exitSlipCost = isMakerExit
            ? 0
            : Math.abs(pos.quantity * finalExitPx) * (halfSpreadFrac + slipFrac);
          const fundingPaid = Math.abs(pos.quantity * pos.entryPrice) * Math.abs(spec.fundingRate) * 0.05;

          const totalGross = sim.partialRealizedGross + remGross;
          const totalFees = sim.entryFee + sim.partialFees + exitFee;
          const totalSlipSpread = sim.entrySpreadAndSlipCost + sim.partialSpreadAndSlip + exitSlipCost;
          const netPnl = totalGross - totalFees - totalSlipSpread - fundingPaid;
          const realizedR = sim.initialRiskUsdt > 0 ? netPnl / sim.initialRiskUsdt : 0;
          const peakNet = Math.max(pos.peakNetPnl ?? 0, netPnl);
          const leftOnTable = Math.max(0, peakNet - netPnl);

          equity += netPnl;
          dailyRealizedPnl += netPnl;
          peakEquity = Math.max(peakEquity, equity);
          const dd = peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0;
          maxDrawdownPct = Math.max(maxDrawdownPct, dd);

          if (netPnl < 0) {
            consecutiveLosses += 1;
            lastLossAt = bar.closeTime;
          } else {
            consecutiveLosses = 0;
          }

          if (isEarly) earlyExitsCount += 1;
          if (isProfitProtect) profitProtectionsCount += 1;

          const entryTimeMs = pos.openedAt ?? bar.openTime;
          const durationSec = Math.max(0, Math.round((bar.closeTime - entryTimeMs) / 1000));
          trades.push({
            symbol: params.symbol,
            strategy: pos.strategy ?? 'MOMENTUM_HARVEST',
            direction: pos.direction,
            marketRegime: pos.marketRegime,
            entryTime: entryTimeMs,
            exitTime: bar.closeTime,
            durationSec,
            entryPrice: pos.entryPrice,
            exitPrice: Number(effectiveExitPx.toFixed(6)),
            quantity: pos.quantity,
            grossPnl: Number(totalGross.toFixed(6)),
            feesPaid: Number(totalFees.toFixed(6)),
            slippageAndSpreadCost: Number(totalSlipSpread.toFixed(6)),
            fundingPaid: Number(fundingPaid.toFixed(6)),
            netPnl: Number(netPnl.toFixed(6)),
            realizedR: Number(realizedR.toFixed(3)),
            peakNetPnl: Number(peakNet.toFixed(6)),
            leftOnTablePnl: Number(leftOnTable.toFixed(6)),
            exitReason: reason,
            adaptiveActionTriggered: sim.adaptiveActionTriggered || isEarly,
            profitProtectTriggered: sim.profitProtectTriggered || isProfitProtect,
            mlProbability: pos.mlProbability ?? null,
          });

          calibrator.recordSlippage(params.symbol, finalExitPx, effectiveExitPx);
          intelMgr.resetSymbol(params.symbol);
          openSim = null;
          closedNow = true;
        };

        // Conservative intra-bar order: SL checked before TP
        if ((barDirection === 'LONG' && bar.low <= sl) || (barDirection === 'SHORT' && bar.high >= sl)) {
          exitPrice = sl;
          exitReason = sim.partialExecuted ? 'TRAILING_BE_STOP' : 'STOP_LOSS';
          closeSimulation(exitPrice, exitReason, false, false);
        }

        // TP1 partial fill (50%)
        if (
          !closedNow &&
          !sim.partialExecuted &&
          ((barDirection === 'LONG' && bar.high >= tp1) || (barDirection === 'SHORT' && bar.low <= tp1))
        ) {
          const halfQty = floorToStep(pos.quantity * 0.5, spec.stepSizeStr);
          if (halfQty >= spec.minQty && pos.quantity - halfQty >= spec.minQty) {
            sim.partialExecuted = true;
            pos.tp1Filled = true;
            const partGross =
              barDirection === 'LONG' ? (tp1 - pos.entryPrice) * halfQty : (pos.entryPrice - tp1) * halfQty;
            sim.partialRealizedGross += partGross;
            sim.partialFees += halfQty * tp1 * spec.makerCommissionRate;
            pos.quantity = Number((pos.quantity - halfQty).toFixed(8));
            const feeBuffer = pos.entryPrice * (spec.takerCommissionRate * 2.2);
            pos.stopLossPrice = roundToTick(
              barDirection === 'LONG' ? pos.entryPrice + feeBuffer : pos.entryPrice - feeBuffer,
              spec.tickSizeStr,
              'nearest'
            );
          }
        }

        // TP2 full target
        if (
          !closedNow &&
          ((barDirection === 'LONG' && bar.high >= tp2) || (barDirection === 'SHORT' && bar.low <= tp2))
        ) {
          closeSimulation(tp2, 'TP2_HIT', false, false);
        }

        // Adaptive Position Intelligence evaluation on bar close
        if (!closedNow && openSim && useIntel) {
          pos.markPrice = bar.close;
          const intel = intelMgr.evaluatePosition({
            position: pos,
            spec,
            book,
            orderflow,
            liquidityMap: liqMap,
            candles1m: window1m,
            candles5m: c5Window,
            adaptiveSlippageBps: calibrator.getExpectedSlippageBps(params.symbol),
            now: bar.closeTime,
          });

          if (intel.action === 'PROFIT_PROTECT' || intel.action === 'FULL_EXIT') {
            closeSimulation(
              bar.close,
              intel.action === 'PROFIT_PROTECT' ? 'PROFIT_PROTECT' : `EARLY_REVERSAL:${intel.reversalSignals.join('+')}`,
              intel.action === 'FULL_EXIT',
              intel.action === 'PROFIT_PROTECT'
            );
          } else if (intel.action === 'PARTIAL_EXIT' && !sim.partialExecuted) {
            const trimQty = floorToStep(pos.quantity * 0.5, spec.stepSizeStr);
            if (trimQty >= spec.minQty && pos.quantity - trimQty >= spec.minQty) {
              sim.partialExecuted = true;
              sim.adaptiveActionTriggered = true;
              const partGross =
                barDirection === 'LONG' ? (bar.close - pos.entryPrice) * trimQty : (pos.entryPrice - bar.close) * trimQty;
              sim.partialRealizedGross += partGross;
              sim.partialFees += trimQty * bar.close * spec.takerCommissionRate;
              sim.partialSpreadAndSlip += trimQty * bar.close * (spreadBps / 2 + baseSlippageBps) / 10000;
              pos.quantity = Number((pos.quantity - trimQty).toFixed(8));
              if (intel.suggestedStopPrice !== null) {
                pos.stopLossPrice = intel.suggestedStopPrice;
              }
            }
          } else if (intel.action === 'TIGHTEN_SL' && intel.suggestedStopPrice !== null) {
            sim.adaptiveActionTriggered = true;
            pos.stopLossPrice = intel.suggestedStopPrice;
          }
        }

        // Conditioned Time Stop fallback
        if (!closedNow && openSim) {
          pos.markPrice = bar.close;
          const tsRes = shouldTriggerTimeStop({
            position: pos,
            orderflow,
            timeStopSeconds: defaultSettings.timeStopSeconds,
            now: bar.closeTime,
          });
          if (tsRes.trigger) {
            closeSimulation(bar.close, 'TIME_STOP', true, false);
          }
        }
        continue;
      }

      // 2. No open position: Evaluate Strategy + Risk Engine strictly causally at bar closeTime
      Date.now = () => bar.closeTime;
      const closeCostEst = estimateRealCloseCost({
        direction: 'LONG',
        remainingNotional: 100,
        takerCommissionRate: spec.takerCommissionRate,
        book,
        adaptiveSlippageBps: calibrator.getExpectedSlippageBps(params.symbol),
        now: bar.closeTime,
      });

      const signal = evaluateStrategies({
        symbol: params.symbol,
        spec,
        candles1m: window1m,
        candles5m: c5Window,
        candles15m: c15Window,
        liquidityMap: liqMap,
        orderflow,
        settings: defaultSettings,
        estimatedCostBps: closeCostEst.totalCloseCostBps * 2,
        scoreFeatures: (features) => {
          if (params.classifier && params.classifier.getArtifact().trees.length > 0) {
            const pred = params.classifier.predictProbability(vectorToArray(features));
            return {
              rawScore: pred.rawProbability,
              mlProbability: pred.rawProbability,
              calibratedProbability: pred.calibratedProbability,
              modelVersion: params.classifier.getArtifact().version,
            };
          }
          // Rule-based deterministic fallback score only when explicitly running baseline comparison without ML model
          const raw = Math.max(0.56, Math.min(0.75, 0.56 + Math.abs(orderflow.tradeImbalance) * 0.2));
          return {
            rawScore: raw,
            mlProbability: raw,
            calibratedProbability: raw,
            modelVersion: 'baseline-rule',
          };
        },
      });

      if (!signal) continue;

      const simAccount: AccountSnapshot = {
        connected: true,
        canTrade: true,
        canWithdraw: false,
        feeTier: 0,
        totalWalletBalance: equity,
        availableBalance: equity * 0.95,
        totalUnrealizedProfit: 0,
        totalMarginBalance: equity,
        totalMaintMargin: 0,
        totalInitialMargin: 0,
        sessionRealizedPnl: dailyRealizedPnl,
        cumulativeRealizedPnl: equity - initialEquity,
        lastSyncedAt: bar.closeTime,
      };

      const risk = evaluateRiskAndCosts(signal, spec, book, {
        account: simAccount,
        settings: defaultSettings,
        openPositions: [],
        dailyRealizedPnl,
        consecutiveLosses,
        lastLossAt,
        lastMarketUpdateAt: bar.closeTime,
        userStreamConnected: true,
        hasActiveOrderForSymbol: false,
        adaptiveSlippageBps: calibrator.getExpectedSlippageBps(params.symbol),
      });

      if (!risk.approved) continue;

      const filledQty = floorToStep(risk.quantity * partialFillRatio, spec.stepSizeStr);
      if (filledQty < spec.minQty || filledQty * signal.entryPrice < spec.minNotional) continue;

      const entrySlipFrac = (spreadBps / 2 + baseSlippageBps) / 10000;
      const actualEntryPx =
        signal.direction === 'LONG'
          ? signal.entryPrice * (1 + entrySlipFrac)
          : signal.entryPrice * (1 - entrySlipFrac);
      const entryNotional = filledQty * actualEntryPx;
      const entryFee = entryNotional * spec.takerCommissionRate;
      const entrySpreadSlip = entryNotional * entrySlipFrac;

      calibrator.recordSlippage(params.symbol, signal.entryPrice, actualEntryPx);

      openSim = {
        pos: {
          symbol: params.symbol,
          direction: signal.direction,
          positionSide: 'BOTH',
          quantity: filledQty,
          entryPrice: actualEntryPx,
          markPrice: actualEntryPx,
          liquidationPrice: risk.liquidationPrice,
          leverage: risk.leverage,
          marginType: 'ISOLATED',
          initialMargin: entryNotional / risk.leverage,
          unrealizedPnl: 0,
          stopLossPrice: roundToTick(signal.stopPrice, spec.tickSizeStr, 'nearest'),
          takeProfit1Price: roundToTick(signal.tp1Price, spec.tickSizeStr, 'nearest'),
          takeProfit2Price: roundToTick(signal.tp2Price, spec.tickSizeStr, 'nearest'),
          tp1Filled: false,
          openedAt: bar.closeTime,
          entryCommissionPaid: entryFee,
          entrySpreadCostEst: entrySpreadSlip,
          entrySlippageBps: baseSlippageBps,
          strategy: signal.strategy,
          signalId: signal.id,
          modelVersion: signal.modelVersion,
          mlProbability: signal.calibratedProbability,
          marketRegime: signal.marketRegime,
        },
        initialRiskUsdt: Math.max(0.01, Math.abs(actualEntryPx - signal.stopPrice) * filledQty),
        entryFee,
        entrySpreadAndSlipCost: entrySpreadSlip,
        partialRealizedGross: 0,
        partialFees: 0,
        partialSpreadAndSlip: 0,
        partialExecuted: false,
        adaptiveActionTriggered: false,
        profitProtectTriggered: false,
      };
    }
  } finally {
    Date.now = origNow;
  }

  const winTrades = trades.filter((t) => t.netPnl > 0);
  const lossTrades = trades.filter((t) => t.netPnl <= 0);
  const wins = winTrades.length;
  const grossWin = winTrades.reduce((s, t) => s + t.netPnl, 0);
  const grossLoss = lossTrades.reduce((s, t) => s + Math.abs(t.netPnl), 0);
  const netPnlUsdt = equity - initialEquity;
  const totalFeesPaid = trades.reduce((s, t) => s + t.feesPaid, 0);
  const totalSlipSpread = trades.reduce((s, t) => s + t.slippageAndSpreadCost, 0);
  const totalFundingPaid = trades.reduce((s, t) => s + t.fundingPaid, 0);
  const avgWinUsdt = winTrades.length > 0 ? grossWin / winTrades.length : 0;
  const avgLossUsdt = lossTrades.length > 0 ? grossLoss / lossTrades.length : 0;
  const avgDurationSec =
    trades.length > 0 ? Math.round(trades.reduce((s, t) => s + t.durationSec, 0) / trades.length) : 0;
  const timeStopCount = trades.filter((t) => t.exitReason === 'TIME_STOP').length;

  const regimeGroups = new Map<string, BacktestTradeRecord[]>();
  for (const t of trades) {
    const reg = t.marketRegime ?? 'UNKNOWN';
    const arr = regimeGroups.get(reg) ?? [];
    arr.push(t);
    regimeGroups.set(reg, arr);
  }
  const regimeSegments: Record<string, SegmentSummary> = {};
  for (const [reg, list] of regimeGroups.entries()) {
    regimeSegments[reg] = summarizeSegment(list);
  }

  return {
    symbol: params.symbol,
    periodStart: closed1m[0].openTime,
    periodEnd: closed1m[closed1m.length - 1].closeTime,
    candlesEvaluated: closed1m.length,
    initialEquity,
    finalEquity: Number(equity.toFixed(4)),
    netPnlUsdt: Number(netPnlUsdt.toFixed(4)),
    returnPct: Number(((netPnlUsdt / initialEquity) * 100).toFixed(2)),
    totalTrades: trades.length,
    winRate: trades.length > 0 ? Number((wins / trades.length).toFixed(4)) : 0,
    profitFactor: grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(3)) : grossWin > 0 ? 5 : 0,
    expectancyUsdt: trades.length > 0 ? Number((netPnlUsdt / trades.length).toFixed(4)) : 0,
    avgWinUsdt: Number(avgWinUsdt.toFixed(4)),
    avgLossUsdt: Number(avgLossUsdt.toFixed(4)),
    avgDurationSec,
    timeStopCount,
    avgR: trades.length > 0 ? Number((trades.reduce((s, t) => s + t.realizedR, 0) / trades.length).toFixed(3)) : 0,
    maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
    totalFeesPaid: Number(totalFeesPaid.toFixed(4)),
    totalSlippageAndSpreadCost: Number(totalSlipSpread.toFixed(4)),
    totalFundingPaid: Number(totalFundingPaid.toFixed(4)),
    earlyExitsCount,
    profitProtectionsCount,
    dataFidelity: 'HISTORICAL_CANDLE_PROXY',
    segments: {
      LONG: summarizeSegment(trades.filter((t) => t.direction === 'LONG')),
      SHORT: summarizeSegment(trades.filter((t) => t.direction === 'SHORT')),
      MOMENTUM_HARVEST: summarizeSegment(trades.filter((t) => t.strategy === 'MOMENTUM_HARVEST')),
      LIQUIDITY_REVERSAL: summarizeSegment(trades.filter((t) => t.strategy === 'LIQUIDITY_REVERSAL')),
    },
    regimeSegments,
    trades,
  };
}

/**
 * Full Chronological Train -> Out-Of-Sample Purged Walk-Forward Paper Replay validation.
 * Trains GBDT + Platt calibrator strictly on earlier split and replays OOS half bar-by-bar.
 */
export function runPaperReplayWalkForward(params: {
  symbol: string;
  candles1m: Candle[];
  candles5m: Candle[];
  candles15m: Candle[];
  candles1h?: Candle[];
  spec?: ContractSpec;
  settings?: Partial<EngineSettings>;
  initialEquityUsdt?: number;
}): PaperReplayWalkForwardReport {
  const closed1m = params.candles1m.filter((c) => c.isClosed);
  if (closed1m.length < 180) {
    throw new Error(`Need at least 180 1m candles for Paper Replay walk-forward (got ${closed1m.length}).`);
  }

  const splitIdx = Math.floor(closed1m.length * 0.55);
  const splitCloseTime = closed1m[splitIdx].closeTime;

  const train1m = closed1m.slice(0, splitIdx);
  const train5m = params.candles5m.filter((c) => c.closeTime <= splitCloseTime);
  const train15m = params.candles15m.filter((c) => c.closeTime <= splitCloseTime);
  const train1h = (params.candles1h ?? []).filter((c) => c.closeTime <= splitCloseTime);

  const trainSamples = buildLabeledSamplesFromCandles(
    params.symbol,
    train1m,
    train5m,
    train15m,
    14,
    train1h
  );

  let classifier: GradientBoostedClassifier | null = null;
  let promotedModelVersion = 'replay-untrained-insufficient-samples';
  let trainingOosMetrics: ClassificationReport = computeClassificationMetrics([], [], []);
  let trainingSegments: TrainingSegmentMetrics = {
    byDirection: {
      LONG: { ...trainingOosMetrics, count: 0, winRate: 0 },
      SHORT: { ...trainingOosMetrics, count: 0, winRate: 0 },
    },
    byStrategy: {
      MOMENTUM_HARVEST: { ...trainingOosMetrics, count: 0, winRate: 0 },
      LIQUIDITY_REVERSAL: { ...trainingOosMetrics, count: 0, winRate: 0 },
    },
    byStrategyDirection: {
      'MOMENTUM_HARVEST:LONG': { ...trainingOosMetrics, count: 0, winRate: 0 },
      'MOMENTUM_HARVEST:SHORT': { ...trainingOosMetrics, count: 0, winRate: 0 },
      'LIQUIDITY_REVERSAL:LONG': { ...trainingOosMetrics, count: 0, winRate: 0 },
      'LIQUIDITY_REVERSAL:SHORT': { ...trainingOosMetrics, count: 0, winRate: 0 },
    },
    baseline: { ...trainingOosMetrics, count: 0, winRate: 0 },
  };

  if (trainSamples.length >= 60) {
    const trainRes = runWalkForwardTraining({
      samples: trainSamples,
      candidateVersion: `replay-${params.symbol.toLowerCase()}`,
    });
    classifier = new GradientBoostedClassifier(trainRes.artifact);
    promotedModelVersion = trainRes.version;
    trainingOosMetrics = trainRes.oosMetrics;
    trainingSegments = trainRes.segmentMetrics;
  }

  // Embargo overlap by giving 60 lookback bars into OOS slice, but evaluating metrics starting after splitIdx
  const test1m = closed1m.slice(Math.max(0, splitIdx - 60));
  const oosBacktestWithIntel = runHistoricalBacktest({
    symbol: params.symbol,
    candles1m: test1m,
    candles5m: params.candles5m,
    candles15m: params.candles15m,
    candles1h: params.candles1h,
    spec: params.spec,
    settings: {
      minMlProbability: CANONICAL_ENGINE_SETTINGS.minMlProbability,
      ...params.settings,
    },
    classifier,
    initialEquityUsdt: params.initialEquityUsdt ?? 1000,
    useAdaptivePositionIntel: true,
  });

  const oosBacktestBaselineStatic = runHistoricalBacktest({
    symbol: params.symbol,
    candles1m: test1m,
    candles5m: params.candles5m,
    candles15m: params.candles15m,
    candles1h: params.candles1h,
    spec: params.spec,
    settings: {
      minMlProbability: CANONICAL_ENGINE_SETTINGS.minMlProbability,
      ...params.settings,
    },
    classifier,
    initialEquityUsdt: params.initialEquityUsdt ?? 1000,
    useAdaptivePositionIntel: false,
  });

  return {
    symbol: params.symbol,
    trainSamplesCount: trainSamples.length,
    promotedModelVersion,
    trainingOosMetrics,
    trainingSegments,
    oosBacktestWithIntel,
    oosBacktestBaselineStatic,
  };
}
