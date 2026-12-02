export type ExchangeId = 'binance' | 'mexc';
export type TradingMode = 'LIVE' | 'PAPER';
export type Timeframe = '1m' | '5m' | '15m' | '1h' | '1d';
export type Direction = 'LONG' | 'SHORT';
export type StrategyType = 'MOMENTUM_HARVEST' | 'LIQUIDITY_REVERSAL';
export type MarketRegime = 'TRENDING_UP' | 'TRENDING_DOWN' | 'RANGING' | 'HIGH_VOLATILITY' | 'LOW_LIQUIDITY';
export type EngineRunState =
  | 'STOPPED'
  | 'INITIALIZING'
  | 'SCANNING'
  | 'READY'
  | 'TRADING'
  | 'PAUSED_RISK'
  | 'ERROR'
  | 'EMERGENCY_STOP';

export interface ExchangeCapabilities {
  exchangeId: ExchangeId;
  restMarketReady: boolean;
  accountReadReady: boolean;
  futuresTradingVerified: boolean;
  executionSupported: boolean;
  withdrawDisabled: boolean;
  positionMode: 'ONE_WAY' | 'HEDGE' | 'UNKNOWN';
  supportedOrderTypes: string[];
  supportsAttachSlTp: boolean;
  supportsStandaloneStopOrders: boolean;
  feeRatesAvailable: boolean;
  diagnosticNote?: string;
  probedAt: number;
}

export interface ExchangeMlStatus {
  exchangeId: ExchangeId;
  activeModelVersion: string;
  lastTrainedAt: string | null;
  lastTrainingStatus: 'IDLE' | 'TRAINING' | 'PROMOTED' | 'KEPT_CHAMPION' | 'WAITING_DATA' | 'ERROR';
  lastTrainingReason: string;
  samplesCount: number;
  realTradeSamplesCount: number;
  driftPsi: number;
  driftStatus: 'OK' | 'WARNING' | 'CRITICAL';
  dataQualityOk: boolean;
  nextScheduledAt: number;
}

export interface PaperAccountSnapshot {
  exchangeId: ExchangeId;
  initialBalance: number;
  walletBalance: number;
  availableBalance: number;
  realizedPnl: number;
  unrealizedPnl: number;
  totalCommission: number;
  tradesCount: number;
  winsCount: number;
  lossesCount: number;
  updatedAt: number;
}

export interface PaperPositionState {
  id: string;
  exchangeId: ExchangeId;
  symbol: string;
  strategy: StrategyType;
  direction: Direction;
  contractSize: number;
  quantity: number;
  entryPrice: number;
  markPrice: number;
  stopLossPrice: number;
  takeProfit1Price: number;
  takeProfit2Price: number;
  tp1Filled: boolean;
  leverage: number;
  initialMargin: number;
  unrealizedPnl: number;
  peakNetPnl: number;
  trailingFloorNetPnl: number | null;
  signalId?: string;
  modelVersion?: string;
  mlPredictedProb?: number | null;
  marketRegime?: MarketRegime;
  openedAt: number;
}

export interface PaperTradeRecord {
  id: string;
  exchangeId: ExchangeId;
  symbol: string;
  strategy: StrategyType;
  direction: Direction;
  contractSize: number;
  quantity: number;
  leverage: number;
  entryPrice: number;
  exitPrice: number;
  grossPnl: number;
  totalCommission: number;
  netPnl: number;
  rMultiple: number;
  exitReason: string;
  outcome: 'WIN' | 'LOSS' | 'BREAKEVEN';
  marketRegime?: MarketRegime;
  mlPredictedProb?: number | null;
  modelVersion?: string;
  openedAt: string;
  closedAt: string;
}

export interface ReadinessChecks {
  binanceRestReady: boolean;
  universeReady: boolean;
  candlesReady: boolean;
  orderbookReady: boolean;
  marketWsReady: boolean;
  accountReady: boolean;
  userStreamReady: boolean;
  positionsReconciled: boolean;
  mlModelReady: boolean;
}

export interface ReadinessReport {
  isReadyToTrade: boolean;
  checks: ReadinessChecks;
  blockingReasons: string[];
  checkedAt: number;
}

export interface Candle {
  openTime: number;
  closeTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  quoteVolume: number;
  trades: number;
  takerBuyBaseVolume: number;
  takerBuyQuoteVolume: number;
  isClosed: boolean;
}

export interface ContractSpec {
  exchangeId?: ExchangeId;
  symbol: string;
  baseAsset: string;
  quoteAsset: string;
  contractType: string;
  status: string;
  contractSize?: number; // 1 for Binance USD-M coin-qty contracts; MEXC uses contractSize (e.g. 0.0001 BTC/contract)
  pricePrecision: number;
  quantityPrecision: number;
  tickSize: number;
  tickSizeStr: string;
  stepSize: number;
  stepSizeStr: string;
  minQty: number;
  maxQty: number;
  marketStepSize: number;
  marketMinQty: number;
  minNotional: number;
  makerCommissionRate: number;
  takerCommissionRate: number;
  leverageBrackets: LeverageBracket[];
  maxLeverage: number;
  fundingRate: number;
  nextFundingTime: number;
  updatedAt: number;
}

export interface LeverageBracket {
  bracket: number;
  initialLeverage: number;
  notionalCap: number;
  notionalFloor: number;
  maintMarginRatio: number;
  cum: number;
}

export interface AggTradeEvent {
  symbol: string;
  aggTradeId: number;
  price: number;
  quantity: number;
  notional: number;
  timestamp: number;
  isBuyerMaker: boolean; // true = aggressive sell, false = aggressive buy
}

export interface OrderBookLevel {
  price: number;
  qty: number;
}

export interface OrderBookSnapshot {
  symbol: string;
  lastUpdateId: number;
  synced: boolean;
  bids: OrderBookLevel[];
  asks: OrderBookLevel[];
  bestBid: number;
  bestAsk: number;
  midPrice: number;
  spreadBps: number;
  updatedAt: number;
}

export interface OrderFlowMetrics {
  symbol: string;
  windowMs: number;
  aggressiveBuyVolume: number;
  aggressiveSellVolume: number;
  volumeDelta: number;
  tradeImbalance: number; // [-1, 1]
  spreadBps: number;
  orderbookImbalanceL5: number;
  orderbookImbalanceL20: number;
  bidDepthNotional: number;
  askDepthNotional: number;
  depthChangeRatio: number;
  bidWalls: OrderBookLevel[];
  askWalls: OrderBookLevel[];
  suddenLiquidityRemoval: boolean;
  largeTradesCount: number;
  absorptionScore: number; // [0, 1]
  absorptionBias?: 'BULLISH_ABSORPTION' | 'BEARISH_ABSORPTION' | 'NONE';
  marketImpactBpsPer10k: number;
  priceResponseRatio: number;
  capturedAt: number;
  dataSource?: 'LIVE_L2_AGGTRADE' | 'HISTORICAL_CANDLE_PROXY';
}

export type LiquidityLevelType =
  | 'PDH'
  | 'PDL'
  | 'ASIAN_HIGH'
  | 'ASIAN_LOW'
  | 'EQH'
  | 'EQL'
  | 'SWING_HIGH'
  | 'SWING_LOW'
  | 'VWAP'
  | 'PRIOR_BREAKOUT'
  | 'LOCAL_CLUSTER';

export interface LiquidityLevel {
  type: LiquidityLevelType;
  timeframe: Timeframe;
  price: number;
  tolerance: number;
  strength: number;
  swept: boolean;
  sweptAt?: number;
  label: string;
}

export interface LiquidityMap {
  symbol: string;
  vwap: number;
  pdh: number | null;
  pdl: number | null;
  asianHigh: number | null;
  asianLow: number | null;
  levels: LiquidityLevel[];
  atr1m: number;
  atr15m: number;
  regime: MarketRegime;
  trend15m: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  trend1h: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  computedAt: number;
}

export interface MLFeatureVector {
  return1m: number;
  return5m: number;
  return15m: number;
  bodyRatio1m: number;
  upperWickAtrRatio: number;
  lowerWickAtrRatio: number;
  atrPct1m: number;
  volatilityRatio: number;
  relativeVolume1m: number;
  volumeDeltaRatio: number;
  orderbookImbalanceL5: number;
  orderbookImbalanceL20: number;
  spreadBps: number;
  nearestLiquidityDistAtr: number;
  sweepDetected: number;
  reclaimConfirmed: number;
  trend15mScore: number;
  trend1hScore: number;
  momentumVelocity: number;
  vwapDistanceAtr: number;
  fundingRateBps: number;
  openInterestChangePct: number;
  marketRegimeCode: number;
  estimatedCostBps: number;
}

export interface SignalCandidate {
  id: string;
  symbol: string;
  strategy: StrategyType;
  direction: Direction;
  entryPrice: number;
  stopPrice: number;
  tp1Price: number;
  tp2Price: number;
  candleCloseTime: number;
  atr1m: number;
  marketRegime: MarketRegime;
  features: MLFeatureVector;
  rawScore: number;
  mlProbability: number | null;
  calibratedProbability: number | null;
  modelVersion: string;
  liquidityContext: {
    sweptLevel?: LiquidityLevel;
    targetLevel?: LiquidityLevel;
    vwap: number;
    pdh: number | null;
    pdl: number | null;
    asianHigh: number | null;
    asianLow: number | null;
  };
  orderflow: OrderFlowMetrics;
  rationale: string[];
}

export interface RiskEvaluation {
  approved: boolean;
  rejectionReason?: string;
  symbol: string;
  direction: Direction;
  leverage: number;
  marginType: 'ISOLATED' | 'CROSSED';
  quantity: number;
  tp1Quantity: number;
  tp2Quantity: number;
  positionNotional: number;
  initialMargin: number;
  maintenanceMargin: number;
  liquidationPrice: number;
  stopDistancePct: number;
  estimatedEntryFee: number;
  estimatedExitFee: number;
  bidAskSpreadCost: number;
  expectedSlippageCost: number;
  marketImpactCost: number;
  estimatedFundingCost: number;
  totalEstimatedCost: number;
  totalEstimatedCostBps: number;
  netExpectedProfit: number;
  netRiskReward: number;
  riskAmountUsdt: number;
}

export interface EngineSettings {
  tradingEnabled: boolean;
  maxRiskPerTradePct: number;
  maxDailyLossPct: number;
  maxOpenPositions: number;
  maxAggregateExposurePct: number;
  maxLeveragePolicy: number;
  consecutiveLossLimit: number;
  cooldownMinutes: number;
  minMlProbability: number;
  minNetRr: number;
  momentumVolumeRatio: number;
  timeStopSeconds: number;
  enableMomentumHarvest: boolean;
  enableLiquidityReversal: boolean;
  preferLowNominalPrice: boolean;
  staleDataThresholdMs: number;
  emergencyStop: boolean;
}

export interface AccountSnapshot {
  exchangeId?: ExchangeId;
  connected: boolean;
  canTrade: boolean;
  canWithdraw: boolean;
  feeTier: number;
  totalWalletBalance: number;
  availableBalance: number;
  totalUnrealizedProfit: number;
  totalMarginBalance: number;
  totalMaintMargin: number;
  totalInitialMargin: number;
  sessionRealizedPnl: number;
  cumulativeRealizedPnl: number;
  lastSyncedAt: number;
  error?: string;
}

export type PositionRiskLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export type PositionManagementAction =
  | 'HOLD'
  | 'TIGHTEN_SL'
  | 'PARTIAL_EXIT'
  | 'FULL_EXIT'
  | 'PROFIT_PROTECT';

export interface PositionIntelligenceEvaluation {
  symbol: string;
  evaluatedAt: number;
  markPrice: number;
  grossUnrealizedPnl: number;
  estimatedEntryCostUsdt: number;
  estimatedCloseCostUsdt: number;
  estimatedCloseCostBps: number;
  netUnrealizedPnl: number;
  peakGrossPnl: number;
  peakNetPnl: number;
  drawdownFromPeakUsdt: number;
  drawdownFromPeakPct: number;
  trailingProtectedActive: boolean;
  trailingFloorNetPnl: number | null;
  currentR: number;
  mfePct: number;
  maePct: number;
  reversalEvidenceCount: number;
  reversalSignals: string[];
  reversalProbability: number;
  riskLevel: PositionRiskLevel;
  action: PositionManagementAction;
  closeFraction: number; // 0 for hold/sl, 0.5 for partial, 1.0 for full
  suggestedStopPrice: number | null;
  suggestedTpPrice: number | null;
  deferDueToSpreadSpike: boolean;
  reason: string;
}

export interface OpenPositionState {
  exchangeId?: ExchangeId;
  symbol: string;
  direction: Direction;
  positionSide: 'LONG' | 'SHORT' | 'BOTH';
  contractSize?: number;
  quantity: number;
  entryPrice: number;
  markPrice: number;
  liquidationPrice: number;
  leverage: number;
  marginType: 'ISOLATED' | 'CROSSED';
  initialMargin: number;
  unrealizedPnl: number;
  stopLossPrice?: number;
  takeProfit1Price?: number;
  takeProfit2Price?: number;
  tp1Filled?: boolean;
  openedAt?: number;
  maePct?: number;
  mfePct?: number;
  peakGrossPnl?: number;
  peakNetPnl?: number;
  trailingFloorNetPnl?: number | null;
  entryCommissionPaid?: number;
  entrySpreadCostEst?: number;
  entrySlippageBps?: number;
  initialQuantity?: number;
  realizedPnlAccumulated?: number;
  totalCommissionPaid?: number;
  fundingFeesPaid?: number;
  partialExitCount?: number;
  adaptivePartialTriggered?: boolean;
  processedTradeIds?: number[];
  signalCandleCloseTime?: number;
  lastIntelAt?: number;
  lastIntelEval?: PositionIntelligenceEvaluation;
  strategy?: StrategyType;
  signalId?: string;
  modelVersion?: string;
  mlProbability?: number | null;
  marketRegime?: MarketRegime;
}

export interface ScannerCandidateSummary {
  symbol: string;
  markPrice: number;
  priceChangePct24h: number;
  quoteVolume24h: number;
  spreadBps: number;
  orderbookImbalance: number;
  volumeDelta1m: number;
  fundingRate: number;
  maxLeverage: number;
  scannerScore: number;
  sparkline: number[];
}

export interface MLModelMetrics {
  version: string;
  algorithm: string;
  accuracy: number;
  precision: number;
  recall: number;
  f1: number;
  rocAuc: number;
  brierScore: number;
  eceCalibration: number;
  oosProfitFactor: number;
  oosExpectedValue: number;
  driftPsi: number;
  isActive: boolean;
  createdAt: string;
}
