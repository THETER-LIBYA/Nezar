import http from 'node:http';
import crypto from 'node:crypto';
import { decryptSecret } from '@/lib/crypto/secrets';
import { normalizeEngineSecret } from '@/lib/server/engine-auth';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { SynchronizedOrderBook } from './binance/orderbook';
import { BinanceFuturesRestClient } from './binance/rest-client';
import { BinanceWebSocketManager } from './binance/ws-manager';
import { fetchRealHistoricalKlines } from './data/binance-public-data';
import { OrderExecutionManager } from './execution/order-manager';
import { PositionIntelligenceManager } from './execution/position-intelligence';
import { vectorToArray } from './ml/features';
import { GradientBoostedClassifier } from './ml/gbdt';
import { CANONICAL_ENGINE_SETTINGS, resolveCanonicalSettings } from './config/defaults';
import { buildLabeledSamplesFromCandles, buildLabeledSamplesFromRealTrades, runWalkForwardTraining } from './ml/trainer';
import { dispatchNotification } from './notifications/push-service';
import { evaluateRiskAndCosts } from './risk/risk-engine';
import { UniverseScanner } from './scanner/universe-scanner';
import { buildLiquidityMap } from './strategy/liquidity-mapper';
import { OrderFlowTracker } from './strategy/orderflow';
import { evaluateStrategies, shouldTriggerTimeStop } from './strategy/strategies';
import type {
  AccountSnapshot,
  Candle,
  ContractSpec,
  EngineRunState,
  EngineSettings,
  PositionIntelligenceEvaluation,
  ReadinessChecks,
  ReadinessReport,
  ScannerCandidateSummary,
  SignalCandidate,
  Timeframe,
} from './types';
import { flushLogsNow, logEvent } from './utils/logger';

export const DEFAULT_SETTINGS: EngineSettings = CANONICAL_ENGINE_SETTINGS;

export class NizarQuantEngine {
  private readonly instanceId = `nqs-${crypto.randomBytes(4).toString('hex')}`;
  private readonly restClient = new BinanceFuturesRestClient();
  private readonly orderFlow = new OrderFlowTracker();
  private readonly scanner = new UniverseScanner(this.restClient);
  private readonly orderManager = new OrderExecutionManager(this.restClient);
  private readonly positionIntel = new PositionIntelligenceManager();
  private readonly wsManager: BinanceWebSocketManager;

  private state: EngineRunState = 'INITIALIZING';
  private settings: EngineSettings = resolveCanonicalSettings();
  private contractSpecs = new Map<string, ContractSpec>();
  private orderBooks = new Map<string, SynchronizedOrderBook>();
  private candles = new Map<string, Record<Timeframe, Candle[]>>();
  private oiChangePctBySymbol = new Map<string, number>();
  private commissionSyncedSymbols = new Set<string>();
  private activeSymbols: string[] = [];
  private topCandidates: ScannerCandidateSummary[] = [];
  private bestSignal: SignalCandidate | null = null;
  private latestPositionIntel = new Map<string, PositionIntelligenceEvaluation>();

  private account: AccountSnapshot = {
    connected: false,
    canTrade: false,
    canWithdraw: false,
    feeTier: 0,
    totalWalletBalance: 0,
    availableBalance: 0,
    totalUnrealizedProfit: 0,
    totalMarginBalance: 0,
    totalMaintMargin: 0,
    totalInitialMargin: 0,
    sessionRealizedPnl: 0,
    cumulativeRealizedPnl: 0,
    lastSyncedAt: 0,
  };

  private mlClassifier = new GradientBoostedClassifier();
  private activeModelVersion = 'untrained';
  private dailyRealizedPnl = 0;
  private consecutiveLosses = 0;
  private lastLossAt = 0;
  private lastSignalLatencyMs = 0;
  private lastOrderLatencyMs = 0;
  private lastPositionIntelAt = 0;
  private lastError: string | null = null;
  private startedAt = Date.now();
  private lastReconciledAt = 0;
  private lastTimeSyncedAt = 0;
  private lastCleanupAt = 0;
  private readonly envCredentialsActive = this.restClient.hasCredentials();
  private loadedEncryptedKeySig: string | null = null;

  private scannerTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private positionSweepTimer: ReturnType<typeof setInterval> | null = null;
  private trainingTimer: ReturnType<typeof setInterval> | null = null;
  private httpServer: http.Server | null = null;

  constructor() {
    this.wsManager = new BinanceWebSocketManager(this.restClient, {
      onKline: (symbol, interval, candle) => this.handleKline(symbol, interval, candle),
      onAggTrade: (trade) => {
        this.orderFlow.recordAggTrade(trade);
        if (this.orderManager.getPosition(trade.symbol) && !this.positionIntel.shouldThrottle(trade.symbol)) {
          void this.evaluateOpenPositionIntelligence(trade.symbol);
        }
      },
      onDepth: (depth) => {
        const ob = this.orderBooks.get(depth.symbol);
        ob?.handleDepthEvent(depth);
      },
      onMarkPrice: (symbol, markPrice, fundingRate, nextFundingTime) => {
        const spec = this.contractSpecs.get(symbol);
        if (spec) {
          spec.fundingRate = fundingRate;
          spec.nextFundingTime = nextFundingTime;
        }
        this.orderManager.updateMarkPrice(symbol, markPrice);
        if (this.orderManager.getPosition(symbol) && !this.positionIntel.shouldThrottle(symbol)) {
          void this.evaluateOpenPositionIntelligence(symbol);
        }
      },
      onUserAccountUpdate: (upd) => {
        const usdt = upd.balances.find((b) => b.asset === 'USDT');
        if (usdt) {
          this.account.totalWalletBalance = usdt.walletBalance;
          this.account.lastSyncedAt = Date.now();
        }
      },
      onUserOrderUpdate: (upd) => {
        const spec = this.contractSpecs.get(upd.symbol);
        void this.orderManager.handleUserOrderUpdate(upd, spec);
      },
      onMarketStreamStateChange: (connected, isReconnect) => {
        if (!connected) {
          for (const ob of this.orderBooks.values()) {
            ob.markUnsynced('Market WebSocket disconnected');
          }
          this.syncDerivedEngineState();
        } else if (isReconnect) {
          for (const ob of this.orderBooks.values()) {
            void ob.invalidateAndResync('Market WebSocket reconnected');
          }
          this.syncDerivedEngineState();
        } else {
          for (const ob of this.orderBooks.values()) {
            if (!ob.isSynced()) {
              void ob.resync();
            }
          }
          this.syncDerivedEngineState();
        }
      },
    });
  }

  public async start(): Promise<void> {
    logEvent('INFO', 'engine', 'Starting NIZAR QUANT SCALPER background engine', {
      instanceId: this.instanceId,
    });

    // Bind HTTP control/health server immediately so Railway /health responds 200
    // with state='INITIALIZING' and isReadyToTrade=false while warm-up runs.
    this.startControlHttpServer();

    await this.loadSettingsAndCredentialsFromSupabase();
    await this.loadActiveMLModel();
    await this.bootstrapExchangeAndAccount();

    this.wsManager.startWatchdog();
    await this.refreshUniverseAndStreams();

    // If no trained champion model exists yet, train initial calibrated GBDT on real Binance historical candles
    if (this.mlClassifier.getArtifact().trees.length === 0) {
      void this.runControlledTrainingCycle().catch((err) => {
        logEvent('WARN', 'ml_trainer', 'Initial background ML bootstrap deferred', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }

    this.scannerTimer = setInterval(() => {
      void this.tickScannerAndManagement();
    }, 30_000);

    this.positionSweepTimer = setInterval(() => {
      void this.sweepOpenPositionsIntelligence();
    }, 5_000);

    this.heartbeatTimer = setInterval(() => {
      this.syncDerivedEngineState();
      void this.persistHeartbeat();
    }, 5_000);

    this.trainingTimer = setInterval(() => {
      void this.runControlledTrainingCycle();
    }, 6 * 60 * 60 * 1000);

    this.syncDerivedEngineState();
    await this.persistHeartbeat();
  }

  public evaluateReadiness(now = Date.now()): ReadinessReport {
    const staleCeiling = Math.max(this.settings.staleDataThresholdMs * 3, 12_000);
    const syncedBookExists = this.activeSymbols.some((sym) => {
      const snap = this.orderBooks.get(sym)?.getSnapshot(5);
      return Boolean(snap && snap.synced && now - snap.updatedAt <= staleCeiling);
    });
    const candlesPopulated = this.activeSymbols.some((sym) => {
      const store = this.candles.get(sym);
      return Boolean(
        store &&
          store['1m'].filter((c) => c.isClosed).length >= 30 &&
          store['15m'].filter((c) => c.isClosed).length >= 10
      );
    });

    const checks: ReadinessChecks = {
      binanceRestReady: this.contractSpecs.size > 0 && this.lastTimeSyncedAt > 0,
      universeReady: this.activeSymbols.length > 0 && this.topCandidates.length > 0,
      candlesReady: candlesPopulated,
      orderbookReady: syncedBookExists,
      marketWsReady: this.wsManager.isMarketConnected() && this.wsManager.getLastMarketMessageAt() > 0,
      accountReady:
        this.restClient.hasCredentials() &&
        this.account.connected &&
        this.account.canTrade &&
        !this.account.canWithdraw,
      userStreamReady: this.wsManager.isUserConnected(),
      positionsReconciled: this.lastReconciledAt > 0,
      mlModelReady: this.mlClassifier.getArtifact().trees.length > 0,
    };

    const blockingReasons: string[] = [];
    if (!checks.binanceRestReady) blockingReasons.push('Binance REST or time sync not ready');
    if (!checks.universeReady) blockingReasons.push('Active futures universe scanner empty');
    if (!checks.candlesReady) blockingReasons.push('1m/15m historical candles not loaded');
    if (!checks.orderbookReady) blockingReasons.push('No synchronized fresh L2 Order Book snapshot');
    if (!checks.marketWsReady) blockingReasons.push('Binance Market WebSocket stream offline or idle');
    if (!checks.accountReady) blockingReasons.push('Authenticated Binance account invalid or lacks trade permission');
    if (!checks.userStreamReady) blockingReasons.push('Binance User Data Stream not connected');
    if (!checks.positionsReconciled) blockingReasons.push('Positions not reconciled with Binance');
    if (!checks.mlModelReady) blockingReasons.push('Trained & calibrated ML champion model not loaded');

    return {
      isReadyToTrade: blockingReasons.length === 0,
      checks,
      blockingReasons,
      checkedAt: now,
    };
  }

  private syncDerivedEngineState(): void {
    if (this.state === 'STOPPED') return;
    if (this.settings.emergencyStop) {
      this.state = 'EMERGENCY_STOP';
      return;
    }
    if (this.state === 'ERROR' && !this.restClient.hasCredentials()) return;

    const readiness = this.evaluateReadiness();
    if (this.settings.tradingEnabled) {
      if (readiness.isReadyToTrade) {
        this.state = 'TRADING';
        this.lastError = null;
      } else {
        this.state = readiness.checks.accountReady ? 'PAUSED_RISK' : 'SCANNING';
        this.lastError = `Paused pending readiness: ${readiness.blockingReasons.slice(0, 2).join('; ')}`;
      }
      return;
    }

    this.state = readiness.isReadyToTrade ? 'READY' : 'SCANNING';
  }

  private async loadSettingsAndCredentialsFromSupabase(): Promise<{ credentialsChanged: boolean }> {
    const supabase = getSupabaseServiceClient();
    if (!supabase) return { credentialsChanged: false };

    const { data: settingsRow } = await supabase
      .from('engine_settings')
      .select('*')
      .eq('profile_name', 'default')
      .maybeSingle();

    if (settingsRow) {
      this.settings = {
        tradingEnabled: Boolean(settingsRow.trading_enabled),
        maxRiskPerTradePct: Number(settingsRow.max_risk_per_trade_pct),
        maxDailyLossPct: Number(settingsRow.max_daily_loss_pct),
        maxOpenPositions: Number(settingsRow.max_open_positions),
        maxAggregateExposurePct: Number(settingsRow.max_aggregate_exposure_pct),
        maxLeveragePolicy: Number(settingsRow.max_leverage_policy),
        consecutiveLossLimit: Number(settingsRow.consecutive_loss_limit),
        cooldownMinutes: Number(settingsRow.cooldown_minutes),
        minMlProbability: Number(settingsRow.min_ml_probability),
        minNetRr: Number(settingsRow.min_net_rr),
        momentumVolumeRatio: Number(settingsRow.momentum_volume_ratio),
        timeStopSeconds: Number(settingsRow.time_stop_seconds),
        enableMomentumHarvest: Boolean(settingsRow.enable_momentum_harvest),
        enableLiquidityReversal: Boolean(settingsRow.enable_liquidity_reversal),
        preferLowNominalPrice: Boolean(settingsRow.prefer_low_nominal_price),
        staleDataThresholdMs: Number(settingsRow.stale_data_threshold_ms),
        emergencyStop: Boolean(settingsRow.emergency_stop),
      };
    }

    let credentialsChanged = false;
    if (!this.envCredentialsActive) {
      const { data: conn } = await supabase
        .from('exchange_connections')
        .select('api_key_encrypted, api_secret_encrypted, updated_at')
        .eq('is_active', true)
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (conn?.api_key_encrypted && conn?.api_secret_encrypted) {
        const sig = `${conn.api_key_encrypted}:${conn.updated_at ?? ''}`;
        if (sig !== this.loadedEncryptedKeySig) {
          try {
            this.restClient.updateCredentials(
              decryptSecret(conn.api_key_encrypted),
              decryptSecret(conn.api_secret_encrypted)
            );
            this.loadedEncryptedKeySig = sig;
            this.commissionSyncedSymbols.clear();
            this.lastError = null;
            credentialsChanged = true;
            logEvent('INFO', 'engine', 'Loaded encrypted Binance credentials from Supabase');
          } catch (err) {
            this.lastError = 'Failed to decrypt stored Binance credentials';
            logEvent('ERROR', 'engine', this.lastError, {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
    }

    return { credentialsChanged };
  }

  private async loadActiveMLModel(): Promise<void> {
    const supabase = getSupabaseServiceClient();
    if (!supabase) return;

    const { data: modelRow } = await supabase
      .from('ml_models')
      .select('version, artifact')
      .eq('is_active', true)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (modelRow?.artifact) {
      this.mlClassifier = new GradientBoostedClassifier(modelRow.artifact);
      this.activeModelVersion = modelRow.version;
      logEvent('INFO', 'ml_registry', 'Loaded active ML champion model', {
        version: this.activeModelVersion,
      });
    }
  }

  private async bootstrapExchangeAndAccount(): Promise<void> {
    try {
      await this.restClient.syncServerTime();
      this.lastTimeSyncedAt = Date.now();
      this.contractSpecs = await this.restClient.getExchangeInfo();
      logEvent('INFO', 'engine', 'Loaded Binance USD-M Futures exchangeInfo', {
        perpetualCount: this.contractSpecs.size,
      });

      if (this.restClient.hasCredentials()) {
        const perm = await this.restClient.verifyCredentialsAndPermissions();
        if (!perm.valid || perm.canWithdraw || !perm.canTrade) {
          this.state = 'ERROR';
          this.lastError =
            perm.error ??
            (perm.canWithdraw
              ? 'SECURITY REFUSAL: API key has withdrawal permission (enableWithdrawals) enabled.'
              : 'Binance API trading permission not enabled.');
          logEvent('ERROR', 'engine', this.lastError, {
            failedPermission: perm.failedPermission ?? null,
          });
          await dispatchNotification({
            eventType: 'BINANCE_ERROR',
            severity: 'ERROR',
            title: 'مشكلة صلاحيات أو اتصال Binance',
            body: this.lastError,
          });
          return;
        }

        const brackets = await this.restClient.getLeverageBrackets();
        for (const [sym, br] of brackets.entries()) {
          const spec = this.contractSpecs.get(sym);
          if (spec) {
            spec.leverageBrackets = br;
            spec.maxLeverage = br[0]?.initialLeverage ?? spec.maxLeverage;
          }
        }

        this.account = await this.restClient.getAccountSnapshot();
        await this.syncDailyIncomeMetrics();
        await this.orderManager.reconcileWithBinance(this.contractSpecs);
        this.lastReconciledAt = Date.now();
        await this.wsManager.connectUserDataStream();
        this.syncDerivedEngineState();
      } else {
        this.state = 'SCANNING';
        logEvent('WARN', 'engine', 'Running in public scanner mode (Binance credentials not yet configured)');
      }
    } catch (err) {
      this.state = 'ERROR';
      this.lastError = err instanceof Error ? err.message : String(err);
      logEvent('ERROR', 'engine', 'Bootstrap failed', { error: this.lastError });
    }
  }

  private async syncDailyIncomeMetrics(): Promise<void> {
    if (!this.restClient.hasCredentials()) return;
    const dayStart = new Date();
    dayStart.setUTCHours(0, 0, 0, 0);
    const income = await this.restClient.getIncomeHistory(undefined, dayStart.getTime(), 200);
    const todayNet = income.reduce((s, r) => s + r.income, 0);
    this.dailyRealizedPnl = Number(todayNet.toFixed(6));
    this.account.sessionRealizedPnl = this.dailyRealizedPnl;

    // Update consecutive losses & cooldown anchor from Supabase trade_history or Binance REALIZED_PNL
    const supabase = getSupabaseServiceClient();
    if (supabase) {
      const { data: recentTrades } = await supabase
        .from('trade_history')
        .select('outcome, closed_at')
        .order('closed_at', { ascending: false })
        .limit(20);

      if (recentTrades && recentTrades.length > 0) {
        let streak = 0;
        let lastLoss = 0;
        for (const t of recentTrades) {
          if (t.outcome === 'LOSS') {
            if (streak === 0) lastLoss = new Date(t.closed_at).getTime();
            streak++;
          } else {
            break;
          }
        }
        this.consecutiveLosses = streak;
        this.lastLossAt = lastLoss;
        return;
      }
    }

    const realizedRows = income
      .filter((r) => r.incomeType === 'REALIZED_PNL')
      .sort((a, b) => b.time - a.time);
    let streak = 0;
    let lastLoss = 0;
    for (const r of realizedRows) {
      if (r.income < 0) {
        if (streak === 0) lastLoss = r.time;
        streak++;
      } else if (r.income > 0) {
        break;
      }
    }
    this.consecutiveLosses = streak;
    this.lastLossAt = lastLoss;
  }

  private async syncSymbolCommissionAndOI(symbol: string): Promise<void> {
    const spec = this.contractSpecs.get(symbol);
    if (!spec) return;

    if (this.restClient.hasCredentials() && !this.commissionSyncedSymbols.has(symbol)) {
      try {
        const rates = await this.restClient.getCommissionRate(symbol);
        spec.makerCommissionRate = rates.maker;
        spec.takerCommissionRate = rates.taker;
        this.commissionSyncedSymbols.add(symbol);
      } catch {
        // Keep conservative spec defaults if rate endpoint throttled
      }
    }

    try {
      const hist = await this.restClient.getOpenInterestHist(symbol, '5m', 2);
      if (hist.length >= 2 && hist[0].sumOpenInterest > 0) {
        const pct = ((hist[1].sumOpenInterest - hist[0].sumOpenInterest) / hist[0].sumOpenInterest) * 100;
        this.oiChangePctBySymbol.set(symbol, pct);
      }
    } catch {
      // Optional OI hist fallback
    }
  }

  private async refreshUniverseAndStreams(): Promise<void> {
    try {
      this.topCandidates = await this.scanner.scanUniverse(this.contractSpecs, {
        maxActiveSymbols: 10,
        minQuoteVolume24h: 15_000_000,
        preferLowNominalPrice: this.settings.preferLowNominalPrice,
      });

      const nextSymbols = this.topCandidates.map((c) => c.symbol);
      for (const pos of this.orderManager.getOpenPositions()) {
        if (!nextSymbols.includes(pos.symbol)) nextSymbols.unshift(pos.symbol);
      }

      this.activeSymbols = nextSymbols.slice(0, 12);

      await Promise.all(
        this.activeSymbols.map(async (sym) => {
          if (!this.orderBooks.has(sym)) {
            this.orderBooks.set(
              sym,
              new SynchronizedOrderBook(sym, this.restClient, {
                onSyncStateChange: () => this.syncDerivedEngineState(),
              })
            );
          }
          if (!this.candles.has(sym)) {
            const [c1, c5, c15, c1h] = await Promise.all([
              this.restClient.getKlines(sym, '1m', 120),
              this.restClient.getKlines(sym, '5m', 100),
              this.restClient.getKlines(sym, '15m', 80),
              this.restClient.getKlines(sym, '1h', 60),
            ]);
            this.candles.set(sym, {
              '1m': c1,
              '5m': c5,
              '15m': c15,
              '1h': c1h,
              '1d': [],
            });
          }
          await this.syncSymbolCommissionAndOI(sym);
        })
      );

      await this.wsManager.setMarketSubscriptions(this.activeSymbols);
      this.syncDerivedEngineState();
    } catch (err) {
      logEvent('ERROR', 'scanner', 'Failed to refresh universe & streams', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async evaluateOpenPositionIntelligence(symbol: string, force = false): Promise<void> {
    const pos = this.orderManager.getPosition(symbol);
    if (!pos || pos.quantity <= 0) return;
    if (!force && this.positionIntel.shouldThrottle(symbol)) return;

    const spec = this.contractSpecs.get(symbol);
    const store = this.candles.get(symbol);
    const book = this.orderBooks.get(symbol)?.getSnapshot(20) ?? null;
    const flow = this.orderFlow.computeMetrics(symbol, book);
    const liqMap = store
      ? buildLiquidityMap({
          symbol,
          spec: spec ?? {
            symbol,
            baseAsset: symbol.replace('USDT', ''),
            quoteAsset: 'USDT',
            contractType: 'PERPETUAL',
            status: 'TRADING',
            pricePrecision: 4,
            quantityPrecision: 2,
            tickSize: 0.0001,
            tickSizeStr: '0.0001',
            stepSize: 0.001,
            stepSizeStr: '0.001',
            minQty: 0.001,
            maxQty: 1_000_000,
            marketStepSize: 0.001,
            marketMinQty: 0.001,
            minNotional: 5,
            makerCommissionRate: 0.0002,
            takerCommissionRate: 0.0005,
            leverageBrackets: [],
            maxLeverage: 20,
            fundingRate: 0,
            nextFundingTime: 0,
            updatedAt: Date.now(),
          },
          candles1m: store['1m'],
          candles5m: store['5m'],
          candles15m: store['15m'],
          candles1h: store['1h'],
        })
      : null;

    const evalRes = this.positionIntel.evaluatePosition({
      position: pos,
      spec,
      book,
      orderflow: flow,
      liquidityMap: liqMap,
      candles1m: store?.['1m'] ?? [],
      candles5m: store?.['5m'] ?? [],
      adaptiveSlippageBps: this.orderManager.getExpectedSlippageBps(symbol),
    });

    this.latestPositionIntel.set(symbol, evalRes);
    this.lastPositionIntelAt = evalRes.evaluatedAt;
    await this.orderManager.persistPositionIntelligence(evalRes);

    if (evalRes.action === 'HOLD') return;

    let actionSuccess = false;
    if (evalRes.action === 'TIGHTEN_SL' && evalRes.suggestedStopPrice !== null && spec) {
      actionSuccess = await this.orderManager.updateStopLossOrder(symbol, evalRes.suggestedStopPrice, spec);
    } else if (evalRes.action === 'PARTIAL_EXIT') {
      const part = await this.orderManager.executePartialClose(symbol, evalRes.closeFraction, evalRes.reason, spec);
      actionSuccess = part.executed;
      if (evalRes.suggestedStopPrice !== null && spec && this.orderManager.getPosition(symbol)) {
        await this.orderManager.updateStopLossOrder(symbol, evalRes.suggestedStopPrice, spec);
      }
    } else if (evalRes.action === 'PROFIT_PROTECT') {
      if (evalRes.closeFraction >= 0.95) {
        actionSuccess = await this.orderManager.closePositionMarket(symbol, evalRes.reason, spec);
      } else {
        const part = await this.orderManager.executePartialClose(symbol, evalRes.closeFraction, evalRes.reason, spec);
        actionSuccess = part.executed;
      }
    } else if (evalRes.action === 'FULL_EXIT') {
      actionSuccess = await this.orderManager.closePositionMarket(symbol, evalRes.reason, spec);
    }

    const supabase = getSupabaseServiceClient();
    if (supabase) {
      await supabase.from('position_management_events').insert({
        symbol,
        action: evalRes.action,
        risk_level: evalRes.riskLevel,
        reversal_probability: evalRes.reversalProbability,
        gross_unrealized_pnl: evalRes.grossUnrealizedPnl,
        net_unrealized_pnl: evalRes.netUnrealizedPnl,
        peak_net_pnl: evalRes.peakNetPnl,
        trailing_floor_net_pnl: evalRes.trailingFloorNetPnl,
        close_cost_bps: evalRes.estimatedCloseCostBps,
        reversal_signals: evalRes.reversalSignals,
        reason: `${evalRes.reason} (exec=${actionSuccess})`,
      });
    }
  }

  private async sweepOpenPositionsIntelligence(): Promise<void> {
    for (const pos of this.orderManager.getOpenPositions()) {
      await this.evaluateOpenPositionIntelligence(pos.symbol, true);
    }
  }

  private async tickScannerAndManagement(): Promise<void> {
    const { credentialsChanged } = await this.loadSettingsAndCredentialsFromSupabase();
    if (credentialsChanged) {
      await this.bootstrapExchangeAndAccount();
    }
    await this.refreshUniverseAndStreams();

    for (const pos of this.orderManager.getOpenPositions()) {
      await this.evaluateOpenPositionIntelligence(pos.symbol, true);
      if (!this.orderManager.getPosition(pos.symbol)) continue;

      const book = this.orderBooks.get(pos.symbol)?.getSnapshot(20) ?? null;
      const flow = this.orderFlow.computeMetrics(pos.symbol, book);
      const timeStop = shouldTriggerTimeStop({
        position: pos,
        orderflow: flow,
        timeStopSeconds: this.settings.timeStopSeconds,
      });
      if (timeStop.trigger) {
        logEvent('INFO', 'trade_mgmt', timeStop.reason ?? 'Time stop triggered', {
          symbol: pos.symbol,
        });
        await this.orderManager.closePositionMarket(
          pos.symbol,
          timeStop.reason ?? 'TIME_STOP',
          this.contractSpecs.get(pos.symbol)
        );
      }
    }

    if (this.restClient.hasCredentials()) {
      try {
        this.account = await this.restClient.getAccountSnapshot();
        await this.syncDailyIncomeMetrics();
        await this.orderManager.reconcileWithBinance(this.contractSpecs);
        this.lastReconciledAt = Date.now();
      } catch (err) {
        logEvent('WARN', 'engine', 'Periodic account sync failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    this.syncDerivedEngineState();

    // Periodic hourly retention cleanup & strategy_metrics aggregation
    if (Date.now() - this.lastCleanupAt > 60 * 60_000) {
      this.lastCleanupAt = Date.now();
      await this.syncStrategyMetrics();
      const supabase = getSupabaseServiceClient();
      if (supabase) {
        void supabase.rpc('cleanup_ephemeral_market_data');
      }
    }
  }

  private async syncStrategyMetrics(): Promise<void> {
    const supabase = getSupabaseServiceClient();
    if (!supabase) return;
    const { data: trades } = await supabase
      .from('trade_history')
      .select('strategy, market_regime, net_pnl, outcome')
      .order('closed_at', { ascending: false })
      .limit(200);

    if (!trades || trades.length === 0) return;

    const groups = new Map<string, typeof trades>();
    for (const t of trades) {
      const key = `${t.strategy}|${t.market_regime ?? 'ALL'}`;
      const list = groups.get(key) ?? [];
      list.push(t);
      groups.set(key, list);
    }

    for (const [key, list] of groups.entries()) {
      const [strategy, marketRegime] = key.split('|');
      const wins = list.filter((t) => t.outcome === 'WIN').length;
      const grossPos = list.reduce((s, t) => s + Math.max(0, Number(t.net_pnl)), 0);
      const grossNeg = list.reduce((s, t) => s + Math.abs(Math.min(0, Number(t.net_pnl))), 0);
      const netSum = list.reduce((s, t) => s + Number(t.net_pnl), 0);
      const pf = grossNeg > 0 ? grossPos / grossNeg : grossPos > 0 ? grossPos : 0;

      await supabase.from('strategy_metrics').upsert(
        {
          window_label: 'RECENT_200',
          strategy,
          symbol: 'ALL',
          market_regime: marketRegime,
          trades_count: list.length,
          win_rate: Number((wins / list.length).toFixed(4)),
          profit_factor: Number(pf.toFixed(4)),
          expected_value: Number((netSum / list.length).toFixed(6)),
          net_pnl: Number(netSum.toFixed(6)),
          computed_at: new Date().toISOString(),
        },
        { onConflict: 'window_label,strategy,symbol,market_regime' }
      );
    }
  }

  private handleKline(symbol: string, interval: Timeframe, candle: Candle): void {
    const store = this.candles.get(symbol);
    if (!store) return;

    const list = store[interval];
    const lastIdx = list.length - 1;
    if (lastIdx >= 0 && list[lastIdx].openTime === candle.openTime) {
      list[lastIdx] = candle;
    } else {
      list.push(candle);
      if (list.length > 250) list.shift();
    }

    if (interval === '1m' && candle.isClosed) {
      if (this.orderManager.getPosition(symbol)) {
        void this.evaluateOpenPositionIntelligence(symbol, true);
      }
      void this.evaluateSymbolOnBarClose(symbol);
    }
  }

  public async evaluateSymbolOnBarClose(symbol: string): Promise<void> {
    if (this.orderManager.isReconciling()) return;
    const t0 = performance.now();
    const spec = this.contractSpecs.get(symbol);
    const store = this.candles.get(symbol);
    const ob = this.orderBooks.get(symbol);
    if (!spec || !store || !ob || !ob.isSynced()) return;
    const book = ob.getSnapshot(25);

    const liquidityMap = buildLiquidityMap({
      symbol,
      spec,
      candles1m: store['1m'],
      candles5m: store['5m'],
      candles15m: store['15m'],
      candles1h: store['1h'],
    });
    const flow = this.orderFlow.computeMetrics(symbol, book);
    const estCostBps =
      spec.takerCommissionRate * 2 * 10000 +
      flow.spreadBps +
      this.orderManager.getExpectedSlippageBps(symbol);
    const oiChange = this.oiChangePctBySymbol.get(symbol) ?? 0;

    const signal = evaluateStrategies({
      symbol,
      spec,
      candles1m: store['1m'],
      candles5m: store['5m'],
      candles15m: store['15m'],
      liquidityMap,
      orderflow: flow,
      settings: this.settings,
      estimatedCostBps: estCostBps,
      openInterestChangePct: oiChange,
      scoreFeatures: (features) => {
        if (this.mlClassifier.getArtifact().trees.length === 0) {
          return {
            rawScore: 0.5,
            mlProbability: null,
            calibratedProbability: null,
            modelVersion: 'untrained',
          };
        }
        const pred = this.mlClassifier.predictProbability(vectorToArray(features));
        return {
          rawScore: pred.rawProbability,
          mlProbability: pred.rawProbability,
          calibratedProbability: pred.calibratedProbability,
          modelVersion: this.activeModelVersion,
        };
      },
    });

    this.lastSignalLatencyMs = Number((performance.now() - t0).toFixed(2));
    if (!signal) return;

    if (
      !this.bestSignal ||
      (signal.calibratedProbability ?? signal.rawScore) >
        (this.bestSignal.calibratedProbability ?? this.bestSignal.rawScore)
    ) {
      this.bestSignal = signal;
    }

    const riskEval = evaluateRiskAndCosts(signal, spec, book, {
      account: this.account,
      settings: this.settings,
      openPositions: this.orderManager.getOpenPositions(),
      dailyRealizedPnl: this.dailyRealizedPnl,
      consecutiveLosses: this.consecutiveLosses,
      lastLossAt: this.lastLossAt,
      lastMarketUpdateAt: this.wsManager.getLastMarketMessageAt(),
      userStreamConnected: this.wsManager.isUserConnected(),
      hasActiveOrderForSymbol: this.orderManager.hasActiveOrderOrPending(symbol),
      adaptiveSlippageBps: this.orderManager.getExpectedSlippageBps(symbol),
    });

    const supabase = getSupabaseServiceClient();
    if (supabase) {
      await supabase.from('signals').insert({
        id: signal.id,
        symbol: signal.symbol,
        strategy: signal.strategy,
        direction: signal.direction,
        entry_price: signal.entryPrice,
        stop_price: signal.stopPrice,
        tp1_price: signal.tp1Price,
        tp2_price: signal.tp2Price,
        suggested_leverage: riskEval.leverage,
        suggested_notional: riskEval.positionNotional,
        ml_probability: signal.mlProbability ?? 0,
        calibrated_probability: signal.calibratedProbability ?? 0,
        model_version: signal.modelVersion,
        net_expected_value: riskEval.netExpectedProfit,
        net_rr: riskEval.netRiskReward,
        estimated_cost_bps: riskEval.totalEstimatedCostBps,
        market_regime: signal.marketRegime,
        orderflow_summary: {
          tradeImbalance: flow.tradeImbalance,
          volumeDelta: flow.volumeDelta,
          spreadBps: flow.spreadBps,
          absorptionScore: flow.absorptionScore,
        },
        liquidity_context: signal.liquidityContext,
        status: riskEval.approved ? 'APPROVED' : 'REJECTED_RISK',
        rejection_reason: riskEval.rejectionReason ?? null,
        candle_close_time: new Date(signal.candleCloseTime).toISOString(),
      });
    }

    if (
      riskEval.approved &&
      this.settings.tradingEnabled &&
      !this.settings.emergencyStop &&
      this.state === 'TRADING'
    ) {
      const tOrd0 = performance.now();
      const execResult = await this.orderManager.executeEntry(signal, riskEval, spec);
      this.lastOrderLatencyMs = Number((performance.now() - tOrd0).toFixed(2));
      if (execResult.success && supabase) {
        await supabase.from('signals').update({ status: 'EXECUTED' }).eq('id', signal.id);
      }
    }
  }

  public async runControlledTrainingCycle(): Promise<{ promoted: boolean; version: string; reason: string }> {
    const trainSymbols = this.activeSymbols.slice(0, 3);
    if (trainSymbols.length === 0) {
      trainSymbols.push('BTCUSDT', 'ETHUSDT');
    }

    const allSamples = [];
    for (const sym of trainSymbols) {
      const [data, c1h] = await Promise.all([
        fetchRealHistoricalKlines(this.restClient, sym, 600),
        this.restClient.getKlines(sym, '1h', 60),
      ]);
      const samples = buildLabeledSamplesFromCandles(
        sym,
        data.candles1m,
        data.candles5m,
        data.candles15m,
        14,
        c1h
      );
      allSamples.push(...samples);
    }

    const supabase = getSupabaseServiceClient();
    if (supabase) {
      const { data: realFeatureRows } = await supabase
        .from('ml_features')
        .select('symbol, candle_close_time, strategy, direction, features, label, realized_r, early_exit_reason')
        .not('label', 'is', null)
        .order('candle_close_time', { ascending: true })
        .limit(500);
      if (realFeatureRows && realFeatureRows.length > 0) {
        allSamples.push(...buildLabeledSamplesFromRealTrades(realFeatureRows));
      }
    }

    let championMetrics = null;
    if (supabase) {
      const { data: champ } = await supabase
        .from('ml_models')
        .select('accuracy, precision_score, recall_score, f1_score, roc_auc, brier_score, ece_calibration, oos_profit_factor, oos_expected_value')
        .eq('is_active', true)
        .limit(1)
        .maybeSingle();

      if (champ) {
        championMetrics = {
          accuracy: Number(champ.accuracy),
          precision: Number(champ.precision_score),
          recall: Number(champ.recall_score),
          f1: Number(champ.f1_score),
          rocAuc: Number(champ.roc_auc),
          brierScore: Number(champ.brier_score),
          eceCalibration: Number(champ.ece_calibration),
          oosProfitFactor: Number(champ.oos_profit_factor),
          oosExpectedValue: Number(champ.oos_expected_value),
          maxDrawdownPct: 0,
        };
      }
    }

    const version = `gbdt-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;
    const result = runWalkForwardTraining({
      samples: allSamples,
      candidateVersion: version,
      championMetrics,
    });

    if (supabase) {
      await supabase.from('ml_models').insert({
        version: result.version,
        algorithm: 'GBDT_PLATT_CALIBRATED',
        is_active: result.promoted,
        is_champion: result.promoted,
        accuracy: result.oosMetrics.accuracy,
        precision_score: result.oosMetrics.precision,
        recall_score: result.oosMetrics.recall,
        f1_score: result.oosMetrics.f1,
        roc_auc: result.oosMetrics.rocAuc,
        brier_score: result.oosMetrics.brierScore,
        ece_calibration: result.oosMetrics.eceCalibration,
        oos_profit_factor: result.oosMetrics.oosProfitFactor,
        oos_expected_value: result.oosMetrics.oosExpectedValue,
        drift_psi: result.driftPsi,
        artifact: result.artifact,
        promoted_at: result.promoted ? new Date().toISOString() : null,
      });

      if (result.promoted) {
        await supabase
          .from('ml_models')
          .update({ is_active: false })
          .neq('version', result.version);
      }

      await supabase.from('ml_training_runs').insert({
        candidate_version: result.version,
        previous_champion_version: this.activeModelVersion,
        folds_count: result.foldsCount,
        metrics: result.oosMetrics,
        segment_metrics: result.segmentMetrics,
        promoted: result.promoted,
        decision_reason: result.decisionReason,
        completed_at: new Date().toISOString(),
      });
    }

    if (result.promoted) {
      this.mlClassifier = new GradientBoostedClassifier(result.artifact);
      this.activeModelVersion = result.version;
    }
    this.syncDerivedEngineState();

    return { promoted: result.promoted, version: result.version, reason: result.decisionReason };
  }

  private async persistHeartbeat(): Promise<void> {
    const supabase = getSupabaseServiceClient();
    if (!supabase) return;

    const readiness = this.evaluateReadiness();
    const memMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
    await supabase.from('engine_status').upsert(
      {
        instance_id: this.instanceId,
        state: this.state,
        binance_rest_connected: this.contractSpecs.size > 0,
        binance_ws_connected: this.wsManager.isMarketConnected(),
        user_stream_connected: this.wsManager.isUserConnected(),
        server_time_offset_ms: this.restClient.getTimeOffsetMs(),
        active_universe_count: this.activeSymbols.length,
        ws_subscribed_streams: this.wsManager.getSubscribedCount(),
        last_signal_latency_ms: this.lastSignalLatencyMs,
        last_order_latency_ms: this.lastOrderLatencyMs,
        memory_rss_mb: memMb,
        active_model_version: this.activeModelVersion,
        readiness_checks: readiness,
        position_intel_updated_at: this.lastPositionIntelAt
          ? new Date(this.lastPositionIntelAt).toISOString()
          : null,
        last_reconciled_at: this.lastReconciledAt ? new Date(this.lastReconciledAt).toISOString() : null,
        last_error: this.lastError,
        heartbeat_at: new Date().toISOString(),
        started_at: new Date(this.startedAt).toISOString(),
      },
      { onConflict: 'instance_id' }
    );
  }

  private isAuthorizedBearer(authHeader: string | undefined, expectedKey: string): boolean {
    if (!expectedKey || !authHeader) return false;
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (!match) return false;
    const provided = match[1].trim();
    if (!provided) return false;
    const providedDigest = crypto.createHash('sha256').update(provided).digest();
    const expectedDigest = crypto.createHash('sha256').update(expectedKey).digest();
    return crypto.timingSafeEqual(providedDigest, expectedDigest);
  }

  public startControlHttpServer(portOverride?: number): http.Server {
    if (this.httpServer) return this.httpServer;

    const port = portOverride ?? Number(process.env.ENGINE_PORT || process.env.PORT || 4000);

    this.httpServer = http.createServer(async (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');

      const method = (req.method ?? 'GET').toUpperCase();
      const rawUrl = req.url ?? '/';
      let pathname = '/';
      try {
        pathname = new URL(rawUrl, 'http://127.0.0.1').pathname;
      } catch {
        pathname = rawUrl.split('?')[0] || '/';
      }
      const normalizedPath = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;

      // Exempt ONLY GET /health from ENGINE_API_KEY authentication for Railway healthchecks.
      // Service health (`ok: true`) is strictly separate from trading readiness (`isReadyToTrade`).
      if (method === 'GET' && normalizedPath === '/health') {
        const readiness = this.evaluateReadiness();
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            ok: true,
            status: 'ok',
            state: this.state,
            isReadyToTrade: readiness.isReadyToTrade,
            timestamp: new Date().toISOString(),
          })
        );
        return;
      }

      const engineKey = normalizeEngineSecret(process.env.ENGINE_API_KEY);
      const requireAuth = Boolean(engineKey) || process.env.NODE_ENV === 'production';
      if (requireAuth && !this.isAuthorizedBearer(req.headers.authorization, engineKey)) {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }

      if (normalizedPath === '/state' && method === 'GET') {
        const readiness = this.evaluateReadiness();
        const bestCand =
          this.bestSignal
            ? this.topCandidates.find((c) => c.symbol === this.bestSignal?.symbol) ?? this.topCandidates[0]
            : this.topCandidates[0];
        const bestOpportunity = this.bestSignal
          ? {
              symbol: this.bestSignal.symbol,
              direction: this.bestSignal.direction,
              strategy: this.bestSignal.strategy,
              hasActiveSignal: true,
              markPrice: bestCand?.markPrice ?? this.bestSignal.entryPrice,
              priceChangePct24h: bestCand?.priceChangePct24h ?? 0,
              sparkline: bestCand?.sparkline ?? [],
              calibratedProbability: this.bestSignal.calibratedProbability,
              marketRegime: this.bestSignal.marketRegime,
              trend15m: this.bestSignal.features.trend15mScore > 0 ? 'BULLISH' : this.bestSignal.features.trend15mScore < 0 ? 'BEARISH' : 'NEUTRAL',
              spreadBps: this.bestSignal.orderflow.spreadBps,
              orderbookImbalanceL5: this.bestSignal.orderflow.orderbookImbalanceL5,
              vwap: this.bestSignal.liquidityContext.vwap,
              pdh: this.bestSignal.liquidityContext.pdh,
              pdl: this.bestSignal.liquidityContext.pdl,
              rationale: this.bestSignal.rationale,
              entryPrice: this.bestSignal.entryPrice,
              stopPrice: this.bestSignal.stopPrice,
              tp1Price: this.bestSignal.tp1Price,
              tp2Price: this.bestSignal.tp2Price,
            }
          : bestCand
            ? {
                symbol: bestCand.symbol,
                direction: bestCand.priceChangePct24h >= 0 ? 'LONG' : 'SHORT',
                strategy: 'SCANNER_WATCH',
                hasActiveSignal: false,
                markPrice: bestCand.markPrice,
                priceChangePct24h: bestCand.priceChangePct24h,
                sparkline: bestCand.sparkline,
                calibratedProbability: null,
                marketRegime: 'SCANNING',
                trend15m: 'NEUTRAL',
                spreadBps: bestCand.spreadBps,
                orderbookImbalanceL5: bestCand.orderbookImbalance,
                vwap: bestCand.markPrice,
                pdh: null,
                pdl: null,
                rationale: ['مراقبة تدفق الأوامر ومناطق السيولة على Railway Engine'],
                entryPrice: bestCand.markPrice,
                stopPrice: null,
                tp1Price: null,
                tp2Price: null,
              }
            : null;

        res.statusCode = 200;
        res.end(
          JSON.stringify({
            instanceId: this.instanceId,
            state: this.state,
            engineState: this.state,
            readiness,
            binancePublicConnected: this.contractSpecs.size > 0,
            settings: this.settings,
            account: this.account,
            openPositions: this.orderManager.getOpenPositions(),
            positionIntelligence: Array.from(this.latestPositionIntel.values()),
            topCandidates: this.topCandidates,
            bestSignal: this.bestSignal,
            bestOpportunity,
            activeModelVersion: this.activeModelVersion,
            rateLimit: this.restClient.getRateLimitState(),
          })
        );
        return;
      }

      if (normalizedPath === '/control' && method === 'POST') {
        let body = '';
        let tooLarge = false;
        req.on('data', (chunk: Buffer | string) => {
          if (tooLarge) return;
          body += chunk.toString();
          if (Buffer.byteLength(body, 'utf8') > 64 * 1024) {
            tooLarge = true;
            res.statusCode = 413;
            res.end(JSON.stringify({ error: 'Payload too large' }));
            req.destroy();
          }
        });
        req.on('end', async () => {
          if (tooLarge) return;
          try {
            const parsed = JSON.parse(body || '{}') as { action?: string };
            if (parsed.action === 'RELOAD_CREDENTIALS') {
              const { credentialsChanged } = await this.loadSettingsAndCredentialsFromSupabase();
              if (credentialsChanged || (this.restClient.hasCredentials() && !this.account.connected)) {
                await this.bootstrapExchangeAndAccount();
              }
              res.statusCode = 200;
              res.end(
                JSON.stringify({
                  ok: true,
                  state: this.state,
                  readiness: this.evaluateReadiness(),
                  hasCredentials: this.restClient.hasCredentials(),
                  canTrade: this.account.canTrade,
                  userStreamConnected: this.wsManager.isUserConnected(),
                })
              );
              return;
            }
            if (parsed.action === 'START_TRADING') {
              // Warm start: NEVER reset scanner, WS streams, orderbooks, or candle buffers!
              const { credentialsChanged } = await this.loadSettingsAndCredentialsFromSupabase();
              if (credentialsChanged || (this.restClient.hasCredentials() && !this.account.connected)) {
                await this.bootstrapExchangeAndAccount();
              }
              const readiness = this.evaluateReadiness();
              if (!readiness.isReadyToTrade) {
                res.statusCode = 409;
                res.end(
                  JSON.stringify({
                    ok: false,
                    error: `المحرك غير جاهز للتداول الحقيقي: ${readiness.blockingReasons.join(' | ')}`,
                    state: this.state,
                    readiness,
                  })
                );
                return;
              }
              this.settings.tradingEnabled = true;
              this.settings.emergencyStop = false;
              this.state = 'TRADING';
              await this.persistHeartbeat();
            } else if (parsed.action === 'STOP_TRADING') {
              this.settings.tradingEnabled = false;
              this.syncDerivedEngineState();
              await this.persistHeartbeat();
            } else if (parsed.action === 'EMERGENCY_STOP') {
              this.settings.tradingEnabled = false;
              this.settings.emergencyStop = true;
              this.state = 'EMERGENCY_STOP';
              for (const pos of this.orderManager.getOpenPositions()) {
                await this.orderManager.closePositionMarket(
                  pos.symbol,
                  'EMERGENCY_STOP',
                  this.contractSpecs.get(pos.symbol)
                );
              }
              await this.persistHeartbeat();
            }
            res.statusCode = 200;
            res.end(JSON.stringify({ ok: true, state: this.state, readiness: this.evaluateReadiness() }));
          } catch (err) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Invalid request' }));
          }
        });
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'Not found' }));
    });

    this.httpServer.listen(port, '0.0.0.0', () => {
      const addr = this.httpServer?.address();
      const listeningPort = typeof addr === 'object' && addr ? addr.port : port;
      logEvent('INFO', 'engine', `Control HTTP server listening on port ${listeningPort}`);
    });
    return this.httpServer;
  }

  public async shutdown(): Promise<void> {
    logEvent('INFO', 'engine', 'Graceful shutdown initiated');
    this.state = 'STOPPED';
    if (this.scannerTimer) clearInterval(this.scannerTimer);
    if (this.positionSweepTimer) clearInterval(this.positionSweepTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.trainingTimer) clearInterval(this.trainingTimer);

    for (const ob of this.orderBooks.values()) {
      ob.stop();
    }

    await this.persistHeartbeat();
    await this.wsManager.shutdown();
    await flushLogsNow();
    this.httpServer?.close();
  }
}

if (require.main === module) {
  const engine = new NizarQuantEngine();
  void engine.start();

  const handleSignal = () => {
    void engine.shutdown().finally(() => process.exit(0));
  };
  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);
}
