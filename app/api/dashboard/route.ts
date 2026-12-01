import { NextResponse } from 'next/server';
import { getSupabaseServiceClient } from '@/lib/supabase/server';
import { resolveServerBinanceClient } from '@/lib/server/binance-resolver';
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
import type { OrderFlowMetrics } from '@/engine/types';

export const dynamic = 'force-dynamic';

export async function GET() {
  const supabase = getSupabaseServiceClient();
  const engineUrl = normalizeEngineUrl(process.env.ENGINE_URL);
  const engineApiKey = normalizeEngineSecret(process.env.ENGINE_API_KEY);

  // 1. Try Railway Background Engine live state first if configured
  let enginePayload: Record<string, unknown> | null = null;
  let engineAuthError = false;
  if (engineUrl) {
    try {
      const resp = await fetch(`${engineUrl}/state`, {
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

  // 2. Load persistent settings, trades, signals, ML models, training runs, metrics & notifications
  const [
    settingsRes,
    tradesRes,
    signalsRes,
    modelRes,
    runsRes,
    strategyMetricsRes,
    logsRes,
    statusRes,
    notifRes,
    connMetaRes,
    posMgmtRes,
  ] = supabase
    ? await Promise.all([
        supabase.from('engine_settings').select('*').eq('profile_name', 'default').maybeSingle(),
        supabase.from('trade_history').select('*').order('closed_at', { ascending: false }).limit(40),
        supabase.from('signals').select('*').order('created_at', { ascending: false }).limit(20),
        supabase
          .from('ml_models')
          .select(
            'version, algorithm, accuracy, precision_score, recall_score, f1_score, roc_auc, brier_score, ece_calibration, oos_profit_factor, oos_expected_value, drift_psi, is_active, created_at'
          )
          .order('created_at', { ascending: false })
          .limit(8),
        supabase
          .from('ml_training_runs')
          .select(
            'id, candidate_version, previous_champion_version, folds_count, promoted, decision_reason, segment_metrics, completed_at'
          )
          .order('completed_at', { ascending: false })
          .limit(6),
        supabase
          .from('strategy_metrics')
          .select('window_label, strategy, market_regime, trades_count, win_rate, profit_factor, expected_value, net_pnl')
          .order('computed_at', { ascending: false })
          .limit(10),
        supabase.from('risk_events').select('*').order('created_at', { ascending: false }).limit(15),
        supabase.from('engine_status').select('*').order('heartbeat_at', { ascending: false }).limit(1).maybeSingle(),
        supabase.from('notifications').select('*').order('created_at', { ascending: false }).limit(15),
        supabase
          .from('exchange_connections')
          .select('api_key_masked, ip_restricted, server_egress_ip, permissions_verified, last_verified_at')
          .eq('is_active', true)
          .limit(1)
          .maybeSingle(),
        supabase
          .from('position_management_events')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(20),
      ])
    : [null, null, null, null, null, null, null, null, null, null, null];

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

  // If Railway engine responded directly, merge with DB history and return immediately
  if (enginePayload) {
    return NextResponse.json({
      source: 'railway_engine',
      engineOnline: true,
      engineAuthError: false,
      engineApiKeyConfigured: Boolean(engineApiKey),
      ...enginePayload,
      settings,
      tradeHistory: tradesRes?.data ?? [],
      recentSignals: signalsRes?.data ?? [],
      mlModels: modelRes?.data ?? [],
      mlTrainingRuns: runsRes?.data ?? [],
      strategyMetrics: strategyMetricsRes?.data ?? [],
      riskEvents: logsRes?.data ?? [],
      notifications: notifRes?.data ?? [],
      positionManagementEvents: posMgmtRes?.data ?? [],
      connectionMeta: connMetaRes?.data ?? null,
      engineHeartbeat: statusRes?.data ?? null,
    });
  }

  // 3. Otherwise query real Binance USD-M Futures directly from server (never fake data!)
  const { client, source: credSource, maskedKey } = await resolveServerBinanceClient();
  let account = {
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
    error: credSource === 'public_only' ? 'مفاتيح Binance API غير مضافة بعد' : undefined,
  };
  let openPositions: unknown[] = [];
  let openOrders: unknown[] = [];
  let binancePublicConnected = false;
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
        sessionRealizedPnl: Number(realizedSum.toFixed(4)),
        cumulativeRealizedPnl: Number(realizedSum.toFixed(4)),
        error: undefined,
      };
      openPositions = pos;
      openOrders = ord;
      binancePublicConnected = true;
    }

    // Hoist active trained ML classifier once before scanning top candidates
    const activeMlRow = await (supabase
      ? supabase
          .from('ml_models')
          .select('version, artifact')
          .eq('is_active', true)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle()
      : Promise.resolve({ data: null }));

    const liveClassifier = activeMlRow?.data?.artifact
      ? new GradientBoostedClassifier(activeMlRow.data.artifact)
      : null;
    mlChampionLoaded = Boolean(liveClassifier && liveClassifier.getArtifact().trees.length > 0);
    const liveModelVersion = activeMlRow?.data?.version ?? 'untrained';

    // Real Public Binance USD-M Futures Universe Scan (top active pairs)
    const specs = await client.getExchangeInfo();
    binancePublicConnected = true;
    const scanner = new UniverseScanner(client);
    const scanned = await scanner.scanUniverse(specs, {
      maxActiveSymbols: 6,
      minQuoteVolume24h: 25_000_000,
      preferLowNominalPrice: settings.preferLowNominalPrice,
    });

    // Fetch real 1m/5m/15m/1h candles for top 3 symbols to evaluate live Liquidity Harvest setups
    const evaluated = await Promise.all(
      scanned.slice(0, 3).map(async (cand) => {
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
        const l5Bid = depth.bids.slice(0, 5).reduce((s, b) => s + b.price * b.qty, 0);
        const l5Ask = depth.asks.slice(0, 5).reduce((s, a) => s + a.price * a.qty, 0);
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
        return {
          cand: { ...cand, spreadBps: Number(spreadBps.toFixed(2)), sparkline },
          signal,
          liqMap,
          flow,
        };
      })
    );

    const validEval = evaluated.filter((x): x is NonNullable<typeof x> => x !== null);
    topCandidates = scanned.map((c) => {
      const match = validEval.find((v) => v.cand.symbol === c.symbol);
      return match ? match.cand : c;
    });

    const withSignal = validEval.filter((v) => v.signal !== null);
    const chosen = withSignal[0] ?? validEval[0] ?? null;

    if (chosen) {
      const sig = chosen.signal;
      bestOpportunity = {
        symbol: chosen.cand.symbol,
        direction: sig?.direction ?? (chosen.liqMap.trend15m === 'BEARISH' ? 'SHORT' : 'LONG'),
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
          `مراقبة السيولة (${chosen.liqMap.levels.length} مستويات محددة)`,
          `الاتجاه 15m: ${chosen.liqMap.trend15m}`,
        ],
        entryPrice: sig?.entryPrice ?? chosen.cand.markPrice,
        stopPrice: sig?.stopPrice ?? null,
        tp1Price: sig?.tp1Price ?? null,
        tp2Price: sig?.tp2Price ?? null,
      };
    }
  } catch (err) {
    account.error = err instanceof Error ? err.message : 'تعذر الاتصال بخادم Binance';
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
          ...(!account.connected ? ['حساب Binance غير مربوط'] : []),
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
    engineOnline: heartbeatFresh,
    engineAuthError,
    engineAuthMessage: engineAuthError ? buildEngineAuthDiagnosticMessage(Boolean(engineApiKey)) : undefined,
    engineApiKeyConfigured: Boolean(engineApiKey),
    engineState: derivedState,
    readiness,
    binancePublicConnected,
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
    mlModels: modelRes?.data ?? [],
    mlTrainingRuns: runsRes?.data ?? [],
    strategyMetrics: strategyMetricsRes?.data ?? [],
    riskEvents: logsRes?.data ?? [],
    notifications: notifRes?.data ?? [],
    positionManagementEvents: posMgmtRes?.data ?? [],
    connectionMeta: connMetaRes?.data ?? null,
    engineHeartbeat: statusRes?.data ?? null,
  });
}
