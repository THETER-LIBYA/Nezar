export type ExchangeId = 'binance' | 'mexc';

export interface DashboardExchangeCapabilities {
  exchangeId: ExchangeId;
  restMarketReady?: boolean;
  accountReadReady?: boolean;
  futuresTradingVerified?: boolean;
  executionSupported: boolean;
  withdrawDisabled?: boolean;
  positionMode?: 'ONE_WAY' | 'HEDGE' | 'UNKNOWN';
  diagnosticNote?: string | null;
  probedAt?: number;
}

export interface DashboardMlStatus {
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
  nextScheduledAt: number | null;
}

export interface DashboardPaperAccount {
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

export interface DashboardPaperPosition {
  id: string;
  exchangeId?: ExchangeId;
  symbol: string;
  strategy: string;
  direction: 'LONG' | 'SHORT';
  contractSize?: number;
  contract_size?: number;
  quantity: number;
  entryPrice?: number;
  entry_price?: number;
  markPrice?: number;
  mark_price?: number;
  stopLossPrice?: number;
  stop_loss_price?: number;
  takeProfit1Price?: number;
  take_profit_1_price?: number;
  takeProfit2Price?: number;
  take_profit_2_price?: number;
  leverage: number;
  unrealizedPnl?: number;
  unrealized_pnl?: number;
  openedAt?: number;
  opened_at?: string;
}

export interface DashboardPaperTrade {
  id: string;
  symbol: string;
  strategy: string;
  direction: 'LONG' | 'SHORT';
  leverage: number;
  entryPrice?: number;
  entry_price?: number;
  exitPrice?: number;
  exit_price?: number;
  netPnl?: number;
  net_pnl?: number;
  rMultiple?: number;
  r_multiple?: number;
  exitReason?: string;
  exit_reason?: string;
  outcome: 'WIN' | 'LOSS' | 'BREAKEVEN';
  closedAt?: string;
  closed_at?: string;
}

export interface DashboardExchangeCompactSummary {
  exchangeId: ExchangeId;
  state: string;
  isReadyToTrade: boolean;
  marketWsReady: boolean;
  accountReady: boolean;
  executionSupported: boolean;
  paperActive: boolean;
  paperWalletBalance: number;
  paperRealizedPnl: number;
  paperTradesCount: number;
  paperOpenPositionsCount?: number;
  activeModelVersion: string;
  mlStatus?: DashboardMlStatus | null;
  walletBalance?: number;
}

export interface DashboardAccount {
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

export interface DashboardSettings {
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

export interface DashboardPositionIntel {
  symbol: string;
  evaluatedAt: number;
  netUnrealizedPnl: number;
  peakNetPnl: number;
  trailingProtectedActive: boolean;
  trailingFloorNetPnl: number | null;
  estimatedCloseCostBps: number;
  reversalEvidenceCount: number;
  reversalSignals: string[];
  reversalProbability: number;
  riskLevel: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  action: 'HOLD' | 'TIGHTEN_SL' | 'PARTIAL_EXIT' | 'FULL_EXIT' | 'PROFIT_PROTECT';
  reason: string;
}

export interface DashboardOpenPosition {
  symbol: string;
  direction: 'LONG' | 'SHORT';
  positionSide: string;
  quantity: number;
  contractSize?: number;
  entryPrice: number;
  markPrice: number;
  liquidationPrice: number;
  leverage: number;
  marginType: string;
  initialMargin: number;
  unrealizedPnl: number;
  stopLossPrice?: number;
  takeProfit1Price?: number;
  takeProfit2Price?: number;
  peakGrossPnl?: number;
  peakNetPnl?: number;
  trailingFloorNetPnl?: number | null;
  lastIntelEval?: DashboardPositionIntel;
}

export interface DashboardReadinessReport {
  isReadyToTrade: boolean;
  checks: {
    binanceRestReady: boolean;
    universeReady: boolean;
    candlesReady: boolean;
    orderbookReady: boolean;
    marketWsReady: boolean;
    accountReady: boolean;
    userStreamReady: boolean;
    positionsReconciled: boolean;
    mlModelReady: boolean;
  };
  blockingReasons: string[];
  checkedAt: number;
}

export interface DashboardOpportunity {
  symbol: string;
  direction: 'LONG' | 'SHORT' | 'NEUTRAL';
  strategy: string;
  hasActiveSignal: boolean;
  markPrice: number;
  priceChangePct24h: number;
  sparkline: number[];
  calibratedProbability: number | null;
  marketRegime: string;
  trend15m: string;
  spreadBps: number;
  orderbookImbalanceL5: number;
  vwap: number;
  pdh: number | null;
  pdl: number | null;
  rationale: string[];
  entryPrice: number;
  stopPrice: number | null;
  tp1Price: number | null;
  tp2Price: number | null;
}

export interface DashboardTradeRow {
  id: string;
  symbol: string;
  strategy: string;
  direction: 'LONG' | 'SHORT';
  leverage: number;
  entry_price: number;
  exit_price: number;
  quantity: number;
  gross_pnl: number;
  total_commission: number;
  net_pnl: number;
  r_multiple: number;
  exit_reason: string;
  outcome: 'WIN' | 'LOSS' | 'BREAKEVEN';
  peak_net_pnl?: number | null;
  protected_pnl?: number | null;
  left_on_table_pnl?: number | null;
  early_exit_triggered?: boolean;
  closed_at: string;
}

export interface DashboardMLModel {
  version: string;
  algorithm: string;
  accuracy: number;
  precision_score: number;
  recall_score: number;
  f1_score: number;
  roc_auc: number;
  brier_score: number;
  ece_calibration: number;
  oos_profit_factor: number;
  oos_expected_value: number;
  drift_psi: number;
  is_active: boolean;
  created_at: string;
}

export interface DashboardData {
  source: string;
  exchangeId?: ExchangeId;
  engineOnline: boolean;
  engineAuthError?: boolean;
  engineAuthMessage?: string;
  engineApiKeyConfigured?: boolean;
  engineState: string;
  readiness?: DashboardReadinessReport;
  capabilities?: DashboardExchangeCapabilities | null;
  mlStatus?: DashboardMlStatus | null;
  paperTrading?: {
    active: boolean;
    account: DashboardPaperAccount;
    openPositions: DashboardPaperPosition[];
    recentTrades: DashboardPaperTrade[];
  };
  exchangesSummary?: {
    binance: DashboardExchangeCompactSummary;
    mexc: DashboardExchangeCompactSummary;
    trainingActiveExchange?: ExchangeId | null;
  };
  connectionsSummary?: {
    binance: { api_key_masked?: string; permissions_verified?: boolean; last_verified_at?: string } | null;
    mexc: { api_key_masked?: string; permissions_verified?: boolean; last_verified_at?: string; capabilities?: DashboardExchangeCapabilities | null } | null;
  };
  binancePublicConnected?: boolean;
  exchangePublicConnected?: boolean;
  credentialsSource?: string;
  maskedKey?: string;
  account: DashboardAccount;
  settings: DashboardSettings;
  openPositions: DashboardOpenPosition[];
  positionIntelligence?: DashboardPositionIntel[];
  positionManagementEvents?: Array<{
    id: string;
    symbol: string;
    action: string;
    risk_level: string;
    reversal_probability: number;
    net_unrealized_pnl: number;
    peak_net_pnl: number;
    reason: string;
    created_at: string;
  }>;
  openOrders?: Array<{
    orderId: number;
    symbol: string;
    side: string;
    type: string;
    origQty: number;
    stopPrice: number;
    price: number;
    status: string;
  }>;
  topCandidates?: Array<{
    symbol: string;
    markPrice: number;
    priceChangePct24h: number;
    quoteVolume24h: number;
    spreadBps: number;
    fundingRate: number;
    scannerScore: number;
  }>;
  bestOpportunity: DashboardOpportunity | null;
  lastSignalRejection?: {
    symbol: string;
    strategy: string;
    direction: string;
    reason: string;
    rejectedAt: number;
  } | null;
  tradeHistory: DashboardTradeRow[];
  recentSignals?: Array<{
    id: string;
    symbol: string;
    strategy: string;
    direction: string;
    calibrated_probability: number;
    net_rr: number;
    status: string;
    rejection_reason?: string;
    created_at: string;
  }>;
  mlModels: DashboardMLModel[];
  mlTrainingRuns?: Array<{
    id: string;
    candidate_version: string;
    previous_champion_version?: string | null;
    folds_count: number;
    promoted: boolean;
    decision_reason: string;
    segment_metrics?: Record<string, unknown>;
    completed_at?: string;
  }>;
  strategyMetrics?: Array<{
    window_label: string;
    strategy: string;
    market_regime: string;
    trades_count: number;
    win_rate: number;
    profit_factor: number;
    expected_value: number;
    net_pnl: number;
  }>;
  connectionMeta?: {
    api_key_masked: string;
    ip_restricted: boolean;
    server_egress_ip?: string | null;
    permissions_verified: boolean;
    last_verified_at?: string;
  } | null;
  engineHeartbeat?: {
    instance_id: string;
    state: string;
    binance_ws_connected: boolean;
    user_stream_connected: boolean;
    server_time_offset_ms: number;
    active_model_version?: string | null;
    memory_rss_mb: number;
    last_signal_latency_ms: number;
    heartbeat_at: string;
  } | null;
  riskEvents?: Array<{
    id: string;
    severity: string;
    event_type: string;
    message: string;
    created_at: string;
  }>;
  notifications?: Array<{
    id: string;
    title: string;
    body: string;
    severity: string;
    created_at: string;
  }>;
}
