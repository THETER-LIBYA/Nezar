import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { parseExchangeId, resolveServerExchangeClient } from '@/lib/server/exchange-resolver';
import {
  buildEngineAuthDiagnosticMessage,
  normalizeEngineSecret,
  normalizeEngineUrl,
} from '@/lib/server/engine-auth';
import { GradientBoostedClassifier } from '@/engine/ml/gbdt';
import { vectorToArray } from '@/engine/ml/features';
import { UniverseScanner } from '@/engine/scanner/universe-scanner';
import { buildLiquidityMap } from '@/engine/strategy/liquidity-mapper';
import { evaluateStrategies } from '@/engine/strategy/strategies';
import { resolveCanonicalSettings } from '@/engine/config/defaults';
import { requireOperatorAuth } from '@/lib/server/operator-auth';
import type { ExchangeId, OrderFlowMetrics } from '@/engine/types';

export const dynamic = 'force-dynamic';

type DbRow = Record<string, any>;

async function withExchangeFallback<T = DbRow>(
  exchangeId: ExchangeId,
  scopedQuery: () => PromiseLike<{ data: T | null; error: unknown }>,
  legacyBinanceQuery?: () => PromiseLike<{ data: T | null; error: unknown }>
): Promise<{ data: T | null; error: unknown }> {
  const res = await scopedQuery();
  if (res.error && exchangeId === 'binance' && legacyBinanceQuery) {
    return legacyBinanceQuery();
  }
  return res;
}

export async function GET(req: NextRequest) {
  const auth = await requireOperatorAuth(req);
  if (!auth.ok) return auth.response;

  const exchangeId = parseExchangeId(req.nextUrl?.searchParams.get('exchange'));
  const exchangeLabel = exchangeId === 'mexc' ? 'MEXC' : 'Binance';
  const supabase = getSupabaseServiceClient();
  const engineUrl = normalizeEngineUrl(process.env.ENGINE_URL);
  const engineApiKey = normalizeEngineSecret(process.env.ENGINE_API_KEY);

  // 1. Try Railway Background Engine live state first if configured
  let enginePayload: Record<string, unknown> | null = null;
  let engineAuthError = false;
  if (engineUrl) {
    const stateUrl = exchangeId === 'mexc' ? `${engineUrl}/state?exchange=mexc` : `${engineUrl}/state`;
    try {
      const resp = await fetch(stateUrl, {
        headers: engineApiKey ? { Authorization: `Bearer ${engineApiKey}` } : {},
        cache: 'no-store',
        signal: AbortSignal.timeout(3500),
      });
      if (resp.ok) {
        enginePayload = (await resp.json()) as Record<string, unknown>;
      } else if (resp.status === 401 || resp.status === 403) {
        engineAuthError = true;
      }
    } catch {
      enginePayload = null;
    }
  }

  // 2. Load persistent settings, trades, signals, ML models, paper trading & status scoped by exchange_id
  const emptyRow: { data: DbRow | null; error: unknown } = { data: null, error: null };
  const emptyList: { data: DbRow[] | null; error: unknown } = { data: null, error: null };
  const [
    settingsRes,
    tradesRes,
    signalsRes,
    modelRes,
    activeModelRes,
    runsRes,
    strategyMetricsRes,
    logsRes,
    statusRes,
    allStatusRes,
    notifRes,
    connMetaRes,
    allConnsRes,
    posMgmtRes,
    paperAccountRes,
    paperPositionsRes,
    paperTradesRes,
    allPaperAccountsRes,
  ] = supabase
    ? await Promise.all([
        withExchangeFallback<DbRow>(
          exchangeId,
          () => supabase.from('engine_settings').select('*').eq('exchange_id', exchangeId).order('updated_at', { ascending: false }).limit(1).maybeSingle(),
          () => supabase.from('engine_settings').select('*').eq('profile_name', 'default').maybeSingle()
        ),
        withExchangeFallback<DbRow[]>(
          exchangeId,
          () => supabase.from('trade_history').select('*').eq('exchange_id', exchangeId).order('closed_at', { ascending: false }).limit(40),
          () => supabase.from('trade_history').select('*').order('closed_at', { ascending: false }).limit(40)
        ),
        withExchangeFallback<DbRow[]>(
          exchangeId,
          () => supabase.from('signals').select('*').eq('exchange_id', exchangeId).order('created_at', { ascending: false }).limit(20),
          () => supabase.from('signals').select('*').order('created_at', { ascending: false }).limit(20)
        ),
        withExchangeFallback<DbRow[]>(
          exchangeId,
          () =>
            supabase
              .from('ml_models')
              .select(
                'version, algorithm, accuracy, precision_score, recall_score, f1_score, roc_auc, brier_score, ece_calibration, oos_profit_factor, oos_expected_value, drift_psi, is_active, created_at'
              )
              .eq('exchange_id', exchangeId)
              .order('created_at', { ascending: false })
              .limit(8),
          () =>
            supabase
              .from('ml_models')
              .select(
                'version, algorithm, accuracy, precision_score, recall_score, f1_score, roc_auc, brier_score, ece_calibration, oos_profit_factor, oos_expected_value, drift_psi, is_active, created_at'
              )
              .order('created_at', { ascending: false })
              .limit(8)
        ),
        withExchangeFallback<DbRow>(
          exchangeId,
          () =>
            supabase
              .from('ml_models')
              .select(
                'version, algorithm, accuracy, precision_score, recall_score, f1_score, roc_auc, brier_score, ece_calibration, oos_profit_factor, oos_expected_value, drift_psi, is_active, created_at'
              )
              .eq('exchange_id', exchangeId)
              .eq('is_active', true)
              .order('created_at', { ascending: false })
              .limit(1)
              .maybeSingle(),
          () =>
            supabase
              .from('ml_models')
              .select(
                'version, algorithm, accuracy, precision_score, recall_score, f1_score, roc_auc, brier_score, ece_calibration, oos_profit_factor, oos_expected_value, drift_psi, is_active, created_at'
              )
              .eq('is_active', true)
              .order('created_at', { ascending: false })
              .limit(1)
              .maybeSingle()
        ),
        withExchangeFallback<DbRow[]>(
          exchangeId,
          () =>
            supabase
              .from('ml_training_runs')
              .select('id, candidate_version, previous_champion_version, folds_count, promoted, decision_reason, segment_metrics, completed_at')
              .eq('exchange_id', exchangeId)
              .order('completed_at', { ascending: false })
              .limit(6),
          () =>
            supabase
              .from('ml_training_runs')
              .select('id, candidate_version, previous_champion_version, folds_count, promoted, decision_reason, segment_metrics, completed_at')
              .order('completed_at', { ascending: false })
              .limit(6)
        ),
        withExchangeFallback<DbRow[]>(
          exchangeId,
          () =>
            supabase
              .from('strategy_metrics')
              .select('window_label, strategy, market_regime, trades_count, win_rate, profit_factor, expected_value, net_pnl')
              .eq('exchange_id', exchangeId)
              .order('computed_at', { ascending: false })
              .limit(10),
          () =>
            supabase
              .from('strategy_metrics')
              .select('window_label, strategy, market_regime, trades_count, win_rate, profit_factor, expected_value, net_pnl')
              .order('computed_at', { ascending: false })
              .limit(10)
        ),
        withExchangeFallback<DbRow[]>(
          exchangeId,
          () => supabase.from('risk_events').select('*').eq('exchange_id', exchangeId).order('created_at', { ascending: false }).limit(15),
          () => supabase.from('risk_events').select('*').order('created_at', { ascending: false }).limit(15)
        ),
        withExchangeFallback<DbRow>(
          exchangeId,
          () => supabase.from('engine_status').select('*').eq('exchange_id', exchangeId).order('heartbeat_at', { ascending: false }).limit(1).maybeSingle(),
          () => supabase.from('engine_status').select('*').order('heartbeat_at', { ascending: false }).limit(1).maybeSingle()
        ),
        supabase.from('engine_status').select('*').order('heartbeat_at', { ascending: false }).limit(6),
        withExchangeFallback<DbRow[]>(
          exchangeId,
          () => supabase.from('notifications').select('*').eq('exchange_id', exchangeId).order('created_at', { ascending: false }).limit(15),
          () => supabase.from('notifications').select('*').order('created_at', { ascending: false }).limit(15)
        ),
        withExchangeFallback<DbRow>(
          exchangeId,
          () =>
            supabase
              .from('exchange_connections')
              .select('exchange_id, api_key_masked, ip_restricted, server_egress_ip, permissions_verified, futures_enabled, withdraw_disabled, capabilities, last_verified_at')
              .eq('exchange_id', exchangeId)
              .eq('is_active', true)
              .order('updated_at', { ascending: false })
              .limit(1)
              .maybeSingle(),
          () =>
            supabase
              .from('exchange_connections')
              .select('api_key_masked, ip_restricted, server_egress_ip, permissions_verified, last_verified_at')
              .eq('is_active', true)
              .limit(1)
              .maybeSingle()
        ),
        supabase
          .from('exchange_connections')
          .select('exchange_id, api_key_masked, permissions_verified, futures_enabled, capabilities, last_verified_at')
          .eq('is_active', true),
        withExchangeFallback<DbRow[]>(
          exchangeId,
          () => supabase.from('position_management_events').select('*').eq('exchange_id', exchangeId).order('created_at', { ascending: false }).limit(20),
          () => supabase.from('position_management_events').select('*').order('created_at', { ascending: false }).limit(20)
        ),
        supabase.from('paper_accounts').select('*').eq('exchange_id', exchangeId).maybeSingle(),
        supabase.from('paper_positions').select('*').eq('exchange_id', exchangeId).eq('status', 'OPEN').order('opened_at', { ascending: false }),
        supabase.from('paper_trades').select('*').eq('exchange_id', exchangeId).order('closed_at', { ascending: false }).limit(40),
        supabase.from('paper_accounts').select('*'),
      ])
    : ([
        emptyRow,
        emptyList,
        emptyList,
        emptyList,
        emptyRow,
        emptyList,
        emptyList,
        emptyList,
        emptyRow,
        emptyList,
        emptyList,
        emptyRow,
        emptyList,
        emptyList,
        emptyRow,
        emptyList,
        emptyList,
        emptyList,
      ] as const);

  const settings = settingsRes?.data
    ? {
        tradingEnabled: Boolean(settingsRes.data.trading_enabled),
        maxRiskPerTradePct: Number(settingsRes.data.max_risk_per_trade_pct),
        maxDailyLossPct: Number(settingsRes.data.max_daily_loss_pct),
        maxOpenPositions: Number(settingsRes.data.max_open_positions),
        maxAggregateExposurePct: Number(settingsRes.data.max_aggregate_exposure_pct),
        maxLeveragePolicy: Number(settingsRes.data.max_leverage_policy),
        consecutiveLossLimit: Number(settingsRes.data.consecutive_loss_limit),
        cooldownMinutes: Number(settingsRes.data.cooldown_minutes),
        minMlProbability: Number(settingsRes.data.min_ml_probability),
        minNetRr: Number(settingsRes.data.min_net_rr),
        momentumVolumeRatio: Number(settingsRes.data.momentum_volume_ratio),
        timeStopSeconds: Number(settingsRes.data.time_stop_seconds),
        enableMomentumHarvest: Boolean(settingsRes.data.enable_momentum_harvest),
        enableLiquidityReversal: Boolean(settingsRes.data.enable_liquidity_reversal),
        preferLowNominalPrice: Boolean(settingsRes.data.prefer_low_nominal_price),
        staleDataThresholdMs: Number(settingsRes.data.stale_data_threshold_ms),
        emergencyStop: Boolean(settingsRes.data.emergency_stop),
      }
    : resolveCanonicalSettings();

  const buildFallbackSummary = (ex: ExchangeId) => {
    const statusRow = (allStatusRes?.data as Array<Record<string, unknown>> | null)?.find(
      (r) => (r.exchange_id ?? 'binance') === ex
    );
    const paperRow = (allPaperAccountsRes?.data as Array<Record<string, unknown>> | null)?.find(
      (r) => r.exchange_id === ex
    );
    const connRow = (allConnsRes?.data as Array<Record<string, unknown>> | null)?.find(
      (r) => (r.exchange_id ?? 'binance') === ex
    );
    return {
      exchangeId: ex,
      state: (statusRow?.state as string) ?? 'SCANNING',
      isReadyToTrade: Boolean((statusRow?.readiness_checks as { isReadyToTrade?: boolean } | undefined)?.isReadyToTrade),
      marketWsReady: Boolean(statusRow?.binance_ws_connected),
      accountReady: Boolean(connRow?.permissions_verified),
      executionSupported: (connRow?.capabilities as { executionSupported?: boolean } | undefined)?.executionSupported ?? true,
      paperActive: Boolean(statusRow?.paper_trading_active ?? true),
      paperWalletBalance: Number(paperRow?.wallet_balance ?? 1000),
      paperRealizedPnl: Number(paperRow?.realized_pnl ?? 0),
      paperTradesCount: Number(paperRow?.trades_count ?? 0),
      activeModelVersion: (statusRow?.active_model_version as string) ?? 'untrained',
      mlStatus: (statusRow?.ml_status as Record<string, unknown> | undefined) ?? null,
    };
  };

  const paperTradingDb = {
    active: Boolean(statusRes?.data?.paper_trading_active ?? true),
    account: paperAccountRes?.data
      ? {
          exchangeId,
          initialBalance: Number(paperAccountRes.data.initial_balance),
          walletBalance: Number(paperAccountRes.data.wallet_balance),
          availableBalance: Number(paperAccountRes.data.available_balance),
          realizedPnl: Number(paperAccountRes.data.realized_pnl),
          unrealizedPnl: Number(paperAccountRes.data.unrealized_pnl),
          totalCommission: Number(paperAccountRes.data.total_commission),
          tradesCount: Number(paperAccountRes.data.trades_count),
          winsCount: Number(paperAccountRes.data.wins_count),
          lossesCount: Number(paperAccountRes.data.losses_count),
          updatedAt: Date.now(),
        }
      : {
          exchangeId,
          initialBalance: 1000,
          walletBalance: 1000,
          availableBalance: 1000,
          realizedPnl: 0,
          unrealizedPnl: 0,
          totalCommission: 0,
          tradesCount: 0,
          winsCount: 0,
          lossesCount: 0,
          updatedAt: Date.now(),
        },
    openPositions: paperPositionsRes?.data ?? [],
    recentTrades: paperTradesRes?.data ?? [],
  };

  const connectionsSummary = {
    binance: (allConnsRes?.data as Array<Record<string, unknown>> | null)?.find(
      (c) => (c.exchange_id ?? 'binance') === 'binance'
    ) ?? null,
    mexc: (allConnsRes?.data as Array<Record<string, unknown>> | null)?.find(
      (c) => c.exchange_id === 'mexc'
    ) ?? null,
  };

  const mergedMlModels: DbRow[] = (() => {
    const recent = modelRes?.data ?? [];
    const activeRow = activeModelRes?.data ?? null;
    if (!activeRow) return recent;
    if (recent.some((m) => m.version === activeRow.version)) return recent;
    return [activeRow, ...recent];
  })();

  // If Railway engine responded directly, merge with DB history and return immediately
  if (enginePayload) {
    return NextResponse.json({
      source: 'railway_engine',
      exchangeId,
      engineOnline: true,
      engineAuthError: false,
      engineApiKeyConfigured: Boolean(engineApiKey),
      ...enginePayload,
      settings: settingsRes?.data ? settings : (enginePayload.settings ?? settings),
      tradeHistory: tradesRes?.data ?? [],
      recentSignals: signalsRes?.data ?? [],
      mlModels: mergedMlModels,
      mlTrainingRuns: runsRes?.data ?? [],
      strategyMetrics: strategyMetricsRes?.data ?? [],
      riskEvents: logsRes?.data ?? [],
      notifications: notifRes?.data ?? [],
      positionManagementEvents: posMgmtRes?.data ?? [],
      connectionMeta: connMetaRes?.data ?? null,
      connectionsSummary,
      engineHeartbeat: statusRes?.data ?? null,
    });
  }

  // 3. Otherwise query real Exchange Futures REST directly from server (never fake data!)
  const { client, source: credSource, maskedKey } = await resolveServerExchangeClient(exchangeId);
  let account = {
    exchangeId,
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
    error: credSource === 'public_only' ? `مفاتيح ${exchangeLabel} API غير مضافة بعد` : undefined,
  };
  let openPositions: unknown[] = [];
  let openOrders: unknown[] = [];
  let binancePublicConnected = false;
  let capabilities =
    (connMetaRes?.data?.capabilities as Record<string, unknown> | null) ?? client.getCapabilities?.() ?? null;
  let topCandidates: Array<{
    symbol: string;
    markPrice: number;
    priceChangePct24h: number;
    quoteVolume24h: number;
    spreadBps: number;
    fundingRate: number;
    maxLeverage: number;
    scannerScore: number;
    sparkline: number[];
  }> = [];
  let bestOpportunity: Record<string, unknown> | null = null;
  let mlChampionLoaded = false;

  try {
    if (client.hasCredentials()) {
      const [acct, pos, ord, income] = await Promise.all([
        client.getAccountSnapshot(),
        client.getPositionRisk(),
        client.getOpenOrders(),
        client.getIncomeHistory('REALIZED_PNL', undefined, 50),
      ]);
      const realizedSum = income.reduce((s, r) => s + r.income, 0);
      account = {
        ...acct,
        exchangeId,
        sessionRealizedPnl: Number(realizedSum.toFixed(4)),
        cumulativeRealizedPnl: Number(realizedSum.toFixed(4)),
        error: undefined,
      };
      openPositions = pos;
      openOrders = ord;
      binancePublicConnected = true;
      if (client.probeCapabilities && !capabilities) {
        capabilities = (await client.probeCapabilities()) as unknown as Record<string, unknown>;
      }
    }

    const activeMlRow = await (supabase
      ? withExchangeFallback<DbRow>(
          exchangeId,
          () =>
            supabase
              .from('ml_models')
              .select('version, artifact')
              .eq('exchange_id', exchangeId)
              .eq('is_active', true)
              .order('created_at', { ascending: false })
              .limit(1)
              .maybeSingle(),
          () =>
            supabase
              .from('ml_models')
              .select('version, artifact')
              .eq('is_active', true)
              .order('created_at', { ascending: false })
              .limit(1)
              .maybeSingle()
        )
      : Promise.resolve({ data: null as DbRow | null }));

    const liveClassifier = activeMlRow?.data?.artifact
      ? new GradientBoostedClassifier(activeMlRow.data.artifact)
      : null;
    mlChampionLoaded = Boolean(liveClassifier && liveClassifier.getArtifact().trees.length > 0);
    const liveModelVersion = activeMlRow?.data?.version ?? 'untrained';

    const specs = await client.getExchangeInfo();
    binancePublicConnected = true;
    const scanner = new UniverseScanner(client);
    const scanned = await scanner.scanUniverse(specs, {
      maxActiveSymbols: 8,
      minQuoteVolume24h: exchangeId === 'mexc' ? 5_000_000 : 15_000_000,
      preferLowNominalPrice: settings.preferLowNominalPrice,
    });

    const toEval = scanned.slice(0, 6);
    const batchSize = exchangeId === 'mexc' ? 2 : 6;
    const evaluated: Array<{
      cand: (typeof scanned)[number];
      signal: ReturnType<typeof evaluateStrategies>;
      liqMap: ReturnType<typeof buildLiquidityMap>;
      flow: OrderFlowMetrics;
      liveFlowScore: number;
    } | null> = [];

    for (let i = 0; i < toEval.length; i += batchSize) {
      const batch = toEval.slice(i, i + batchSize);
      const batchRes = await Promise.all(
        batch.map(async (cand) => {
          try {
            const spec = specs.get(cand.symbol);
            if (!spec) return null;
            const [c1, c5, c15, c1h, depth] = await Promise.all([
              client.getKlines(cand.symbol, '1m', 90),
              client.getKlines(cand.symbol, '5m', 60),
              client.getKlines(cand.symbol, '15m', 48),
              client.getKlines(cand.symbol, '1h', 48),
              client.getDepth(cand.symbol, 20),
            ]);

            const bestBid = depth.bids[0]?.price ?? cand.markPrice;
            const bestAsk = depth.asks[0]?.price ?? cand.markPrice;
            const mid = (bestBid + bestAsk) / 2;
            const spreadBps = mid > 0 ? ((bestAsk - bestBid) / mid) * 10000 : cand.spreadBps;
            const contractMult = spec.contractSize ?? 1;
            const l5Bid = depth.bids.slice(0, 5).reduce((s, b) => s + b.price * b.qty * contractMult, 0);
            const l5Ask = depth.asks.slice(0, 5).reduce((s, a) => s + a.price * a.qty * contractMult, 0);
            const obImb = l5Bid + l5Ask > 0 ? (l5Bid - l5Ask) / (l5Bid + l5Ask) : 0;

            const closed1m = c1.filter((c) => c.isClosed);
            const lastBar = closed1m[closed1m.length - 1];
            const takerBuyRatio =
              lastBar && lastBar.volume > 0
                ? (2 * lastBar.takerBuyBaseVolume - lastBar.volume) / lastBar.volume
                : 0;

            const flow: OrderFlowMetrics = {
              symbol: cand.symbol,
              windowMs: 60_000,
              dataSource: 'LIVE_L2_AGGTRADE',
              aggressiveBuyVolume: lastBar?.takerBuyQuoteVolume ?? 0,
              aggressiveSellVolume: Math.max(0, (lastBar?.quoteVolume ?? 0) - (lastBar?.takerBuyQuoteVolume ?? 0)),
              volumeDelta: 2 * (lastBar?.takerBuyQuoteVolume ?? 0) - (lastBar?.quoteVolume ?? 0),
              tradeImbalance: takerBuyRatio,
              spreadBps,
              orderbookImbalanceL5: obImb,
              orderbookImbalanceL20: obImb,
              bidDepthNotional: l5Bid,
              askDepthNotional: l5Ask,
              depthChangeRatio: 0,
              bidWalls: [],
              askWalls: [],
              suddenLiquidityRemoval: false,
              largeTradesCount: 0,
              absorptionScore: 0,
              marketImpactBpsPer10k: spreadBps,
              priceResponseRatio: 0,
              capturedAt: Date.now(),
            };

            const liqMap = buildLiquidityMap({
              symbol: cand.symbol,
              spec,
              candles1m: c1,
              candles5m: c5,
              candles15m: c15,
              candles1h: c1h,
            });

            const signal = evaluateStrategies({
              symbol: cand.symbol,
              spec,
              candles1m: c1,
              candles5m: c5,
              candles15m: c15,
              liquidityMap: liqMap,
              orderflow: flow,
              settings,
              estimatedCostBps: 10 + spreadBps,
              scoreFeatures: (f) => {
                if (!liveClassifier || liveClassifier.getArtifact().trees.length === 0) {
                  return {
                    rawScore: 0.5,
                    mlProbability: null,
                    calibratedProbability: null,
                    modelVersion: 'untrained',
                  };
                }
                const pred = liveClassifier.predictProbability(vectorToArray(f));
                return {
                  rawScore: pred.rawProbability,
                  mlProbability: pred.rawProbability,
                  calibratedProbability: pred.calibratedProbability,
                  modelVersion: liveModelVersion,
                };
              },
            });

            const sparkline = closed1m.slice(-20).map((c) => c.close);
            const liveFlowScore =
              Math.abs(obImb) * 14 +
              Math.abs(takerBuyRatio) * 10 -
              Math.min(10, spreadBps * 0.4) +
              cand.scannerScore * 0.35;
            return {
              cand: { ...cand, spreadBps: Number(spreadBps.toFixed(2)), sparkline },
              signal,
              liqMap,
              flow,
              liveFlowScore,
            };
          } catch {
            return null;
          }
        })
      );
      evaluated.push(...batchRes);
    }

    const validEval = evaluated.filter((x): x is NonNullable<typeof x> => x !== null);
    topCandidates = scanned.map((c) => {
      const match = validEval.find((v) => v.cand.symbol === c.symbol);
      return match ? match.cand : c;
    });

    const withSignal = validEval
      .filter((v) => v.signal !== null)
      .sort(
        (a, b) =>
          (b.signal?.calibratedProbability ?? b.signal?.rawScore ?? 0) -
          (a.signal?.calibratedProbability ?? a.signal?.rawScore ?? 0)
      );
    const byLiveFlow = [...validEval].sort((a, b) => b.liveFlowScore - a.liveFlowScore);
    const chosen = withSignal[0] ?? byLiveFlow[0] ?? null;

    if (chosen) {
      const sig = chosen.signal;
      const scanDirection =
        chosen.liqMap.trend15m === 'BEARISH'
          ? 'SHORT'
          : chosen.liqMap.trend15m === 'BULLISH'
            ? 'LONG'
            : chosen.flow.orderbookImbalanceL5 >= 0.12
              ? 'LONG'
              : chosen.flow.orderbookImbalanceL5 <= -0.12
                ? 'SHORT'
                : 'NEUTRAL';
      bestOpportunity = {
        symbol: chosen.cand.symbol,
        direction: sig?.direction ?? scanDirection,
        strategy: sig?.strategy ?? 'SCANNER_WATCH',
        hasActiveSignal: Boolean(sig),
        markPrice: chosen.cand.markPrice,
        priceChangePct24h: chosen.cand.priceChangePct24h,
        sparkline: chosen.cand.sparkline,
        calibratedProbability: sig?.calibratedProbability ?? null,
        marketRegime: chosen.liqMap.regime,
        trend15m: chosen.liqMap.trend15m,
        spreadBps: chosen.flow.spreadBps,
        orderbookImbalanceL5: chosen.flow.orderbookImbalanceL5,
        vwap: chosen.liqMap.vwap,
        pdh: chosen.liqMap.pdh,
        pdl: chosen.liqMap.pdl,
        rationale: sig?.rationale ?? [
          `مراقبة السيولة على ${exchangeLabel} (${chosen.liqMap.levels.length} مستويات محددة)`,
          `الاتجاه 15m: ${chosen.liqMap.trend15m} | مراقبة ${topCandidates.length} أزواج حية`,
        ],
        entryPrice: sig?.entryPrice ?? chosen.cand.markPrice,
        stopPrice: sig?.stopPrice ?? null,
        tp1Price: sig?.tp1Price ?? null,
        tp2Price: sig?.tp2Price ?? null,
      };
    } else if (topCandidates.length > 0) {
      const fallback = topCandidates[0];
      bestOpportunity = {
        symbol: fallback.symbol,
        direction: 'NEUTRAL',
        strategy: 'SCANNER_WATCH',
        hasActiveSignal: false,
        markPrice: fallback.markPrice,
        priceChangePct24h: fallback.priceChangePct24h,
        sparkline: fallback.sparkline ?? [],
        calibratedProbability: null,
        marketRegime: 'SCANNING',
        trend15m: 'NEUTRAL',
        spreadBps: fallback.spreadBps,
        orderbookImbalanceL5: 0,
        vwap: fallback.markPrice,
        pdh: null,
        pdl: null,
        rationale: [`مراقبة ${topCandidates.length} أزواج حية على ${exchangeLabel}`],
        entryPrice: fallback.markPrice,
        stopPrice: null,
        tp1Price: null,
        tp2Price: null,
      };
    }
  } catch (err) {
    account.error = err instanceof Error ? err.message : `تعذر الاتصال بخادم ${exchangeLabel}`;
  }

  const trades = tradesRes?.data ?? [];
  const cumulativeFromDb = trades.reduce((s, t) => s + Number(t.net_pnl ?? 0), 0);
  const heartbeatFresh = Boolean(
    statusRes?.data?.heartbeat_at &&
      Date.now() - new Date(statusRes.data.heartbeat_at).getTime() < 30_000
  );
  const readiness = statusRes?.data?.readiness_checks && heartbeatFresh
    ? statusRes.data.readiness_checks
    : {
        isReadyToTrade: false,
        checks: {
          binanceRestReady: binancePublicConnected,
          universeReady: topCandidates.length > 0,
          candlesReady: bestOpportunity !== null,
          orderbookReady: bestOpportunity !== null,
          marketWsReady: Boolean(heartbeatFresh && statusRes?.data?.binance_ws_connected),
          accountReady: Boolean(account.connected && account.canTrade && !account.canWithdraw),
          userStreamReady: Boolean(heartbeatFresh && statusRes?.data?.user_stream_connected),
          positionsReconciled: Boolean(heartbeatFresh && statusRes?.data?.last_reconciled_at),
          mlModelReady: mlChampionLoaded,
        },
        blockingReasons: [
          ...(!heartbeatFresh ? ['محرك Railway الخلفي غير متصل عبر ENGINE_URL'] : []),
          ...(engineAuthError ? [buildEngineAuthDiagnosticMessage(Boolean(engineApiKey))] : []),
          ...(!account.connected ? [`حساب ${exchangeLabel} غير مربوط`] : []),
          ...(!mlChampionLoaded ? ['نموذج التعلم الآلي غير مدرّب بعد'] : []),
        ],
        checkedAt: Date.now(),
      };

  const derivedState =
    statusRes?.data?.state ??
    (settings.emergencyStop
      ? 'EMERGENCY_STOP'
      : readiness.isReadyToTrade
        ? settings.tradingEnabled
          ? 'TRADING'
          : 'READY'
        : binancePublicConnected
          ? 'SCANNING'
          : 'STOPPED');

  return NextResponse.json({
    source: 'vercel_direct',
    exchangeId,
    engineOnline: heartbeatFresh,
    engineAuthError,
    engineAuthMessage: engineAuthError ? buildEngineAuthDiagnosticMessage(Boolean(engineApiKey)) : undefined,
    engineApiKeyConfigured: Boolean(engineApiKey),
    engineState: derivedState,
    readiness,
    capabilities,
    mlStatus: statusRes?.data?.ml_status ?? null,
    paperTrading: paperTradingDb,
    exchangesSummary: {
      binance: buildFallbackSummary('binance'),
      mexc: buildFallbackSummary('mexc'),
    },
    connectionsSummary,
    binancePublicConnected,
    exchangePublicConnected: binancePublicConnected,
    credentialsSource: credSource,
    maskedKey,
    account: {
      ...account,
      cumulativeRealizedPnl:
        account.cumulativeRealizedPnl !== 0 ? account.cumulativeRealizedPnl : cumulativeFromDb,
    },
    settings,
    openPositions,
    openOrders,
    topCandidates,
    bestOpportunity,
    tradeHistory: trades,
    recentSignals: signalsRes?.data ?? [],
    mlModels: mergedMlModels,
    mlTrainingRuns: runsRes?.data ?? [],
    strategyMetrics: strategyMetricsRes?.data ?? [],
    riskEvents: logsRes?.data ?? [],
    notifications: notifRes?.data ?? [],
    positionManagementEvents: posMgmtRes?.data ?? [],
    connectionMeta: connMetaRes?.data ?? null,
    engineHeartbeat: statusRes?.data ?? null,
  });
}
