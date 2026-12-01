-- ==============================================================================
-- NIZAR QUANT SCALPER — Complete Supabase PostgreSQL Schema & RLS Migration
-- Target: Binance USD-M Futures | Liquidity Harvest | ML Pipeline | Audit Logs
-- ==============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ------------------------------------------------------------------------------
-- Utility: Auto-update updated_at column
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

-- ------------------------------------------------------------------------------
-- 1. accounts (Synced real Binance USD-M Futures account snapshots)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_label TEXT NOT NULL DEFAULT 'primary',
  exchange TEXT NOT NULL DEFAULT 'binance_usdm_futures',
  can_trade BOOLEAN NOT NULL DEFAULT FALSE,
  can_withdraw BOOLEAN NOT NULL DEFAULT FALSE,
  fee_tier INTEGER NOT NULL DEFAULT 0,
  total_wallet_balance NUMERIC(24, 8) NOT NULL DEFAULT 0,
  available_balance NUMERIC(24, 8) NOT NULL DEFAULT 0,
  total_unrealized_pnl NUMERIC(24, 8) NOT NULL DEFAULT 0,
  total_margin_balance NUMERIC(24, 8) NOT NULL DEFAULT 0,
  total_maint_margin NUMERIC(24, 8) NOT NULL DEFAULT 0,
  total_initial_margin NUMERIC(24, 8) NOT NULL DEFAULT 0,
  session_realized_pnl NUMERIC(24, 8) NOT NULL DEFAULT 0,
  cumulative_realized_pnl NUMERIC(24, 8) NOT NULL DEFAULT 0,
  last_synced_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_label)
);

DROP TRIGGER IF EXISTS trg_accounts_updated_at ON public.accounts;
CREATE TRIGGER trg_accounts_updated_at
BEFORE UPDATE ON public.accounts
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ------------------------------------------------------------------------------
-- 2. exchange_connections (Encrypted API keys; NEVER exposed via client queries)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.exchange_connections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID REFERENCES public.accounts(id) ON DELETE CASCADE,
  exchange TEXT NOT NULL DEFAULT 'binance_usdm_futures',
  api_key_masked TEXT NOT NULL,
  api_key_encrypted TEXT NOT NULL,
  api_secret_encrypted TEXT NOT NULL,
  ip_restricted BOOLEAN NOT NULL DEFAULT FALSE,
  server_egress_ip TEXT,
  permissions_verified BOOLEAN NOT NULL DEFAULT FALSE,
  futures_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  withdraw_disabled BOOLEAN NOT NULL DEFAULT TRUE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  last_verified_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_exchange_connections_updated_at ON public.exchange_connections;
CREATE TRIGGER trg_exchange_connections_updated_at
BEFORE UPDATE ON public.exchange_connections
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ------------------------------------------------------------------------------
-- 3. engine_settings (Risk, Strategy, Execution & Scanner Configuration)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.engine_settings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_name TEXT NOT NULL DEFAULT 'default',
  trading_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  max_risk_per_trade_pct NUMERIC(6, 3) NOT NULL DEFAULT 0.800 CHECK (max_risk_per_trade_pct > 0 AND max_risk_per_trade_pct <= 5.0),
  max_daily_loss_pct NUMERIC(6, 3) NOT NULL DEFAULT 3.000 CHECK (max_daily_loss_pct > 0 AND max_daily_loss_pct <= 25.0),
  max_open_positions INTEGER NOT NULL DEFAULT 2 CHECK (max_open_positions >= 1 AND max_open_positions <= 10),
  max_aggregate_exposure_pct NUMERIC(8, 3) NOT NULL DEFAULT 200.000,
  max_leverage_policy INTEGER NOT NULL DEFAULT 20 CHECK (max_leverage_policy >= 1 AND max_leverage_policy <= 125),
  consecutive_loss_limit INTEGER NOT NULL DEFAULT 3 CHECK (consecutive_loss_limit >= 1 AND consecutive_loss_limit <= 20),
  cooldown_minutes INTEGER NOT NULL DEFAULT 15,
  min_ml_probability NUMERIC(5, 4) NOT NULL DEFAULT 0.5600 CHECK (min_ml_probability >= 0.45 AND min_ml_probability <= 0.95),
  min_net_rr NUMERIC(6, 3) NOT NULL DEFAULT 1.400,
  momentum_volume_ratio NUMERIC(6, 3) NOT NULL DEFAULT 1.300,
  time_stop_seconds INTEGER NOT NULL DEFAULT 240 CHECK (time_stop_seconds >= 60 AND time_stop_seconds <= 900),
  enable_momentum_harvest BOOLEAN NOT NULL DEFAULT TRUE,
  enable_liquidity_reversal BOOLEAN NOT NULL DEFAULT TRUE,
  prefer_low_nominal_price BOOLEAN NOT NULL DEFAULT TRUE,
  stale_data_threshold_ms INTEGER NOT NULL DEFAULT 3500,
  emergency_stop BOOLEAN NOT NULL DEFAULT FALSE,
  updated_by TEXT NOT NULL DEFAULT 'system',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (profile_name)
);

DROP TRIGGER IF EXISTS trg_engine_settings_updated_at ON public.engine_settings;
CREATE TRIGGER trg_engine_settings_updated_at
BEFORE UPDATE ON public.engine_settings
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ------------------------------------------------------------------------------
-- 4. engine_status (Railway background daemon state & heartbeat)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.engine_status (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  instance_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL DEFAULT 'STOPPED' CHECK (state IN ('STOPPED', 'INITIALIZING', 'SCANNING', 'READY', 'TRADING', 'PAUSED_RISK', 'ERROR', 'EMERGENCY_STOP')),
  binance_rest_connected BOOLEAN NOT NULL DEFAULT FALSE,
  binance_ws_connected BOOLEAN NOT NULL DEFAULT FALSE,
  user_stream_connected BOOLEAN NOT NULL DEFAULT FALSE,
  server_time_offset_ms INTEGER NOT NULL DEFAULT 0,
  active_universe_count INTEGER NOT NULL DEFAULT 0,
  ws_subscribed_streams INTEGER NOT NULL DEFAULT 0,
  last_signal_latency_ms NUMERIC(10, 2) NOT NULL DEFAULT 0,
  last_order_latency_ms NUMERIC(10, 2) NOT NULL DEFAULT 0,
  memory_rss_mb NUMERIC(10, 2) NOT NULL DEFAULT 0,
  cpu_load_pct NUMERIC(6, 2) NOT NULL DEFAULT 0,
  active_model_version TEXT,
  readiness_checks JSONB NOT NULL DEFAULT '{}'::jsonb,
  position_intel_updated_at TIMESTAMPTZ,
  last_reconciled_at TIMESTAMPTZ,
  last_error TEXT,
  heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_engine_status_updated_at ON public.engine_status;
CREATE TRIGGER trg_engine_status_updated_at
BEFORE UPDATE ON public.engine_status
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ------------------------------------------------------------------------------
-- 5. market_snapshots (Top scanner snapshots & dynamic contract metadata)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.market_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  symbol TEXT NOT NULL,
  mark_price NUMERIC(24, 10) NOT NULL,
  index_price NUMERIC(24, 10),
  price_change_pct_24h NUMERIC(10, 4) NOT NULL DEFAULT 0,
  quote_volume_24h NUMERIC(28, 4) NOT NULL DEFAULT 0,
  spread_bps NUMERIC(10, 4) NOT NULL DEFAULT 0,
  orderbook_imbalance NUMERIC(8, 4) NOT NULL DEFAULT 0,
  volume_delta_1m NUMERIC(24, 6) NOT NULL DEFAULT 0,
  funding_rate NUMERIC(12, 8) NOT NULL DEFAULT 0,
  open_interest NUMERIC(28, 6),
  tick_size NUMERIC(24, 10) NOT NULL,
  step_size NUMERIC(24, 10) NOT NULL,
  min_qty NUMERIC(24, 10) NOT NULL,
  min_notional NUMERIC(24, 8) NOT NULL,
  max_leverage INTEGER NOT NULL,
  scanner_score NUMERIC(10, 4) NOT NULL DEFAULT 0,
  sparkline JSONB NOT NULL DEFAULT '[]'::jsonb,
  captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_market_snapshots_symbol_time ON public.market_snapshots (symbol, captured_at DESC);
CREATE INDEX IF NOT EXISTS idx_market_snapshots_score ON public.market_snapshots (captured_at DESC, scanner_score DESC);

-- ------------------------------------------------------------------------------
-- 6. liquidity_levels (Mapped PDH/PDL, Asian High/Low, EQH/EQL, VWAP, Swings)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.liquidity_levels (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  symbol TEXT NOT NULL,
  level_type TEXT NOT NULL CHECK (level_type IN ('PDH', 'PDL', 'ASIAN_HIGH', 'ASIAN_LOW', 'EQH', 'EQL', 'SWING_HIGH', 'SWING_LOW', 'VWAP', 'PRIOR_BREAKOUT', 'LOCAL_CLUSTER')),
  timeframe TEXT NOT NULL CHECK (timeframe IN ('1m', '5m', '15m', '1h', '1d')),
  price NUMERIC(24, 10) NOT NULL,
  tolerance NUMERIC(24, 10) NOT NULL DEFAULT 0,
  strength NUMERIC(6, 3) NOT NULL DEFAULT 1.0,
  swept BOOLEAN NOT NULL DEFAULT FALSE,
  swept_at TIMESTAMPTZ,
  valid_from TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_liquidity_levels_active ON public.liquidity_levels (symbol, swept, valid_from DESC);

-- ------------------------------------------------------------------------------
-- 7. signals (Evaluated opportunities from Liquidity Harvest + ML scoring)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.signals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  symbol TEXT NOT NULL,
  strategy TEXT NOT NULL CHECK (strategy IN ('MOMENTUM_HARVEST', 'LIQUIDITY_REVERSAL')),
  direction TEXT NOT NULL CHECK (direction IN ('LONG', 'SHORT')),
  entry_price NUMERIC(24, 10) NOT NULL,
  stop_price NUMERIC(24, 10) NOT NULL,
  tp1_price NUMERIC(24, 10) NOT NULL,
  tp2_price NUMERIC(24, 10) NOT NULL,
  suggested_leverage INTEGER NOT NULL,
  suggested_notional NUMERIC(24, 8) NOT NULL,
  ml_probability NUMERIC(6, 5) NOT NULL,
  calibrated_probability NUMERIC(6, 5) NOT NULL,
  model_version TEXT,
  net_expected_value NUMERIC(24, 8) NOT NULL,
  net_rr NUMERIC(8, 4) NOT NULL,
  estimated_cost_bps NUMERIC(10, 4) NOT NULL,
  market_regime TEXT NOT NULL,
  orderflow_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  liquidity_context JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'CANDIDATE' CHECK (status IN ('CANDIDATE', 'APPROVED', 'REJECTED_RISK', 'REJECTED_ML', 'EXECUTED', 'EXPIRED')),
  rejection_reason TEXT,
  candle_close_time TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_signals_created_status ON public.signals (created_at DESC, status);
CREATE INDEX IF NOT EXISTS idx_signals_symbol_time ON public.signals (symbol, created_at DESC);

-- ------------------------------------------------------------------------------
-- 8. positions (Active & reconciled Binance USD-M Futures positions)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.positions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  symbol TEXT NOT NULL,
  position_side TEXT NOT NULL CHECK (position_side IN ('LONG', 'SHORT', 'BOTH')),
  direction TEXT NOT NULL CHECK (direction IN ('LONG', 'SHORT')),
  signal_id UUID REFERENCES public.signals(id) ON DELETE SET NULL,
  quantity NUMERIC(24, 10) NOT NULL,
  remaining_quantity NUMERIC(24, 10) NOT NULL,
  entry_price NUMERIC(24, 10) NOT NULL,
  mark_price NUMERIC(24, 10) NOT NULL,
  liquidation_price NUMERIC(24, 10) NOT NULL DEFAULT 0,
  leverage INTEGER NOT NULL,
  margin_type TEXT NOT NULL DEFAULT 'ISOLATED' CHECK (margin_type IN ('ISOLATED', 'CROSSED')),
  initial_margin NUMERIC(24, 8) NOT NULL DEFAULT 0,
  unrealized_pnl NUMERIC(24, 8) NOT NULL DEFAULT 0,
  stop_loss_price NUMERIC(24, 10),
  take_profit_1_price NUMERIC(24, 10),
  take_profit_2_price NUMERIC(24, 10),
  tp1_filled BOOLEAN NOT NULL DEFAULT FALSE,
  peak_gross_pnl NUMERIC(24, 8) NOT NULL DEFAULT 0,
  peak_net_pnl NUMERIC(24, 8) NOT NULL DEFAULT 0,
  trailing_floor_net_pnl NUMERIC(24, 8),
  reversal_probability NUMERIC(6, 5),
  reversal_risk_level TEXT,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'PARTIAL_TP', 'CLOSING', 'CLOSED')),
  opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_positions_open ON public.positions (status, symbol);
DROP TRIGGER IF EXISTS trg_positions_updated_at ON public.positions;
CREATE TRIGGER trg_positions_updated_at
BEFORE UPDATE ON public.positions
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ------------------------------------------------------------------------------
-- 9. orders (Idempotent Binance order lifecycle records)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  position_id UUID REFERENCES public.positions(id) ON DELETE SET NULL,
  signal_id UUID REFERENCES public.signals(id) ON DELETE SET NULL,
  binance_order_id BIGINT,
  client_order_id TEXT NOT NULL UNIQUE,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('BUY', 'SELL')),
  order_type TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('ENTRY', 'STOP_LOSS', 'TAKE_PROFIT_1', 'TAKE_PROFIT_2', 'TIME_STOP', 'EMERGENCY_CLOSE')),
  reduce_only BOOLEAN NOT NULL DEFAULT FALSE,
  price NUMERIC(24, 10),
  stop_price NUMERIC(24, 10),
  orig_qty NUMERIC(24, 10) NOT NULL,
  executed_qty NUMERIC(24, 10) NOT NULL DEFAULT 0,
  avg_fill_price NUMERIC(24, 10) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'NEW', 'PARTIALLY_FILLED', 'FILLED', 'CANCELED', 'REJECTED', 'EXPIRED', 'EXPIRED_IN_MATCH', 'UNKNOWN_RECONCILE')),
  error_code INTEGER,
  error_message TEXT,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_orders_symbol_status ON public.orders (symbol, status, submitted_at DESC);
DROP TRIGGER IF EXISTS trg_orders_updated_at ON public.orders;
CREATE TRIGGER trg_orders_updated_at
BEFORE UPDATE ON public.orders
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ------------------------------------------------------------------------------
-- 10. fills (Exact execution fills & commissions from Binance User Stream/REST)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.fills (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID REFERENCES public.orders(id) ON DELETE CASCADE,
  binance_trade_id BIGINT NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('BUY', 'SELL')),
  price NUMERIC(24, 10) NOT NULL,
  qty NUMERIC(24, 10) NOT NULL,
  quote_qty NUMERIC(24, 8) NOT NULL,
  commission NUMERIC(24, 10) NOT NULL DEFAULT 0,
  commission_asset TEXT NOT NULL DEFAULT 'USDT',
  realized_pnl NUMERIC(24, 8) NOT NULL DEFAULT 0,
  is_maker BOOLEAN NOT NULL DEFAULT FALSE,
  trade_time TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (symbol, binance_trade_id)
);

CREATE INDEX IF NOT EXISTS idx_fills_time ON public.fills (trade_time DESC);

-- ------------------------------------------------------------------------------
-- 11. trade_history (Completed trade journal with MAE/MFE & net realized PnL)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.trade_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  position_id UUID REFERENCES public.positions(id) ON DELETE SET NULL,
  signal_id UUID REFERENCES public.signals(id) ON DELETE SET NULL,
  symbol TEXT NOT NULL,
  strategy TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('LONG', 'SHORT')),
  leverage INTEGER NOT NULL,
  entry_price NUMERIC(24, 10) NOT NULL,
  exit_price NUMERIC(24, 10) NOT NULL,
  quantity NUMERIC(24, 10) NOT NULL,
  gross_pnl NUMERIC(24, 8) NOT NULL,
  total_commission NUMERIC(24, 8) NOT NULL DEFAULT 0,
  funding_fee NUMERIC(24, 8) NOT NULL DEFAULT 0,
  net_pnl NUMERIC(24, 8) NOT NULL,
  return_pct NUMERIC(10, 4) NOT NULL DEFAULT 0,
  r_multiple NUMERIC(8, 4) NOT NULL DEFAULT 0,
  mae_pct NUMERIC(10, 4) DEFAULT 0,
  mfe_pct NUMERIC(10, 4) DEFAULT 0,
  duration_seconds INTEGER NOT NULL DEFAULT 0,
  exit_reason TEXT NOT NULL,
  market_regime TEXT,
  ml_predicted_prob NUMERIC(6, 5),
  model_version TEXT,
  peak_net_pnl NUMERIC(24, 8),
  protected_pnl NUMERIC(24, 8),
  left_on_table_pnl NUMERIC(24, 8),
  early_exit_triggered BOOLEAN NOT NULL DEFAULT FALSE,
  actual_slippage_bps NUMERIC(10, 4),
  outcome TEXT NOT NULL CHECK (outcome IN ('WIN', 'LOSS', 'BREAKEVEN')),
  opened_at TIMESTAMPTZ NOT NULL,
  closed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_trade_history_closed ON public.trade_history (closed_at DESC);
CREATE INDEX IF NOT EXISTS idx_trade_history_symbol ON public.trade_history (symbol, closed_at DESC);

-- ------------------------------------------------------------------------------
-- 12. execution_costs (Pre-trade estimated vs post-trade actual cost audit)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.execution_costs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  signal_id UUID REFERENCES public.signals(id) ON DELETE SET NULL,
  trade_id UUID REFERENCES public.trade_history(id) ON DELETE CASCADE,
  symbol TEXT NOT NULL,
  estimated_entry_fee NUMERIC(24, 8) NOT NULL,
  estimated_exit_fee NUMERIC(24, 8) NOT NULL,
  estimated_spread_cost NUMERIC(24, 8) NOT NULL,
  estimated_slippage_cost NUMERIC(24, 8) NOT NULL,
  estimated_funding_cost NUMERIC(24, 8) NOT NULL DEFAULT 0,
  actual_total_commission NUMERIC(24, 8),
  actual_slippage_bps NUMERIC(10, 4),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ------------------------------------------------------------------------------
-- 13. risk_events (Circuit breakers, rejected trades, daily loss triggers)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.risk_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  severity TEXT NOT NULL CHECK (severity IN ('INFO', 'WARNING', 'CRITICAL', 'HALT')),
  event_type TEXT NOT NULL,
  symbol TEXT,
  message TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  resolved BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_risk_events_created ON public.risk_events (created_at DESC);

-- ------------------------------------------------------------------------------
-- 14. strategy_metrics (Aggregated metrics by strategy, symbol, and regime)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.strategy_metrics (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  window_label TEXT NOT NULL,
  strategy TEXT NOT NULL,
  symbol TEXT NOT NULL DEFAULT 'ALL',
  market_regime TEXT NOT NULL DEFAULT 'ALL',
  trades_count INTEGER NOT NULL DEFAULT 0,
  win_rate NUMERIC(6, 4) NOT NULL DEFAULT 0,
  profit_factor NUMERIC(10, 4) NOT NULL DEFAULT 0,
  expected_value NUMERIC(24, 8) NOT NULL DEFAULT 0,
  max_drawdown_pct NUMERIC(8, 4) NOT NULL DEFAULT 0,
  net_pnl NUMERIC(24, 8) NOT NULL DEFAULT 0,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (window_label, strategy, symbol, market_regime)
);

-- ------------------------------------------------------------------------------
-- 15. ml_features (Strict timestamp-aligned feature vectors; no lookahead)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ml_features (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  signal_id UUID REFERENCES public.signals(id) ON DELETE SET NULL,
  symbol TEXT NOT NULL,
  candle_close_time TIMESTAMPTZ NOT NULL,
  strategy TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('LONG', 'SHORT')),
  features JSONB NOT NULL,
  label INTEGER CHECK (label IN (0, 1)),
  realized_r NUMERIC(8, 4),
  early_exit_reason TEXT,
  protected_pnl NUMERIC(24, 8),
  left_on_table_pnl NUMERIC(24, 8),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (symbol, candle_close_time, strategy, direction)
);

CREATE INDEX IF NOT EXISTS idx_ml_features_labeled ON public.ml_features (label, candle_close_time DESC);

-- ------------------------------------------------------------------------------
-- 16. ml_datasets (Immutable versioned training dataset snapshots)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ml_datasets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  dataset_tag TEXT NOT NULL UNIQUE,
  symbols TEXT[] NOT NULL,
  row_count INTEGER NOT NULL,
  positive_rate NUMERIC(6, 4) NOT NULL,
  date_from TIMESTAMPTZ NOT NULL,
  date_to TIMESTAMPTZ NOT NULL,
  leakage_check_passed BOOLEAN NOT NULL DEFAULT FALSE,
  lookahead_check_passed BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ------------------------------------------------------------------------------
-- 17. ml_models (Versioned serialized GBDT + Platt calibrator weights & metrics)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ml_models (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  version TEXT NOT NULL UNIQUE,
  algorithm TEXT NOT NULL DEFAULT 'GBDT_PLATT_CALIBRATED',
  dataset_id UUID REFERENCES public.ml_datasets(id) ON DELETE SET NULL,
  is_active BOOLEAN NOT NULL DEFAULT FALSE,
  is_champion BOOLEAN NOT NULL DEFAULT FALSE,
  accuracy NUMERIC(6, 4) NOT NULL,
  precision_score NUMERIC(6, 4) NOT NULL,
  recall_score NUMERIC(6, 4) NOT NULL,
  f1_score NUMERIC(6, 4) NOT NULL,
  roc_auc NUMERIC(6, 4) NOT NULL,
  brier_score NUMERIC(6, 4) NOT NULL,
  ece_calibration NUMERIC(6, 4) NOT NULL,
  oos_profit_factor NUMERIC(10, 4) NOT NULL,
  oos_expected_value NUMERIC(12, 6) NOT NULL,
  drift_psi NUMERIC(8, 4) NOT NULL DEFAULT 0,
  artifact JSONB NOT NULL,
  promoted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ml_models_active ON public.ml_models (is_active, created_at DESC);

-- ------------------------------------------------------------------------------
-- 18. ml_training_runs (Walk-forward validation & promotion audit trail)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ml_training_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_version TEXT NOT NULL,
  previous_champion_version TEXT,
  folds_count INTEGER NOT NULL,
  purge_bars INTEGER NOT NULL DEFAULT 5,
  embargo_bars INTEGER NOT NULL DEFAULT 5,
  metrics JSONB NOT NULL,
  segment_metrics JSONB NOT NULL DEFAULT '{}'::jsonb,
  promoted BOOLEAN NOT NULL DEFAULT FALSE,
  decision_reason TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

-- ------------------------------------------------------------------------------
-- 19. notifications (Real Web Push + in-app critical event notifications)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'INFO' CHECK (severity IN ('INFO', 'SUCCESS', 'WARNING', 'ERROR')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  delivered_push BOOLEAN NOT NULL DEFAULT FALSE,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_notifications_created ON public.notifications (created_at DESC);

-- ------------------------------------------------------------------------------
-- 20. push_subscriptions (Web Push VAPID browser subscriptions)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.push_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_push_subscriptions_updated_at ON public.push_subscriptions;
CREATE TRIGGER trg_push_subscriptions_updated_at
BEFORE UPDATE ON public.push_subscriptions
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ------------------------------------------------------------------------------
-- 21. system_logs (Structured redacted engine & execution audit logs)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.system_logs (
  id BIGSERIAL PRIMARY KEY,
  level TEXT NOT NULL CHECK (level IN ('DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL')),
  component TEXT NOT NULL,
  message TEXT NOT NULL,
  context JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_system_logs_created ON public.system_logs (created_at DESC);

-- ------------------------------------------------------------------------------
-- 22. position_management_events (Adaptive Position Intelligence & Profit Protect)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.position_management_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  symbol TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('HOLD', 'TIGHTEN_SL', 'PARTIAL_EXIT', 'FULL_EXIT', 'PROFIT_PROTECT')),
  risk_level TEXT NOT NULL CHECK (risk_level IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
  reversal_probability NUMERIC(6, 5) NOT NULL,
  gross_unrealized_pnl NUMERIC(24, 8) NOT NULL,
  net_unrealized_pnl NUMERIC(24, 8) NOT NULL,
  peak_net_pnl NUMERIC(24, 8) NOT NULL DEFAULT 0,
  trailing_floor_net_pnl NUMERIC(24, 8),
  close_cost_bps NUMERIC(10, 4) NOT NULL DEFAULT 0,
  reversal_signals JSONB NOT NULL DEFAULT '[]'::jsonb,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pos_mgmt_events_created ON public.position_management_events (symbol, created_at DESC);

-- ------------------------------------------------------------------------------
-- Idempotent Upgrade Patch for Existing Installations
-- ------------------------------------------------------------------------------
ALTER TABLE public.engine_status DROP CONSTRAINT IF EXISTS engine_status_state_check;
ALTER TABLE public.engine_status ADD CONSTRAINT engine_status_state_check
  CHECK (state IN ('STOPPED', 'INITIALIZING', 'SCANNING', 'READY', 'TRADING', 'PAUSED_RISK', 'ERROR', 'EMERGENCY_STOP'));
ALTER TABLE public.engine_status ADD COLUMN IF NOT EXISTS readiness_checks JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.engine_status ADD COLUMN IF NOT EXISTS position_intel_updated_at TIMESTAMPTZ;

ALTER TABLE public.positions ADD COLUMN IF NOT EXISTS peak_gross_pnl NUMERIC(24, 8) NOT NULL DEFAULT 0;
ALTER TABLE public.positions ADD COLUMN IF NOT EXISTS peak_net_pnl NUMERIC(24, 8) NOT NULL DEFAULT 0;
ALTER TABLE public.positions ADD COLUMN IF NOT EXISTS trailing_floor_net_pnl NUMERIC(24, 8);
ALTER TABLE public.positions ADD COLUMN IF NOT EXISTS reversal_probability NUMERIC(6, 5);
ALTER TABLE public.positions ADD COLUMN IF NOT EXISTS reversal_risk_level TEXT;

ALTER TABLE public.trade_history ADD COLUMN IF NOT EXISTS peak_net_pnl NUMERIC(24, 8);
ALTER TABLE public.trade_history ADD COLUMN IF NOT EXISTS protected_pnl NUMERIC(24, 8);
ALTER TABLE public.trade_history ADD COLUMN IF NOT EXISTS left_on_table_pnl NUMERIC(24, 8);
ALTER TABLE public.trade_history ADD COLUMN IF NOT EXISTS early_exit_triggered BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.trade_history ADD COLUMN IF NOT EXISTS actual_slippage_bps NUMERIC(10, 4);

ALTER TABLE public.ml_features ADD COLUMN IF NOT EXISTS signal_id UUID REFERENCES public.signals(id) ON DELETE SET NULL;
ALTER TABLE public.ml_features ADD COLUMN IF NOT EXISTS early_exit_reason TEXT;
ALTER TABLE public.ml_features ADD COLUMN IF NOT EXISTS protected_pnl NUMERIC(24, 8);
ALTER TABLE public.ml_features ADD COLUMN IF NOT EXISTS left_on_table_pnl NUMERIC(24, 8);
CREATE INDEX IF NOT EXISTS idx_ml_features_signal_id ON public.ml_features (signal_id);

ALTER TABLE public.ml_training_runs ADD COLUMN IF NOT EXISTS segment_metrics JSONB NOT NULL DEFAULT '{}'::jsonb;

-- ------------------------------------------------------------------------------
-- Retention & Cleanup Policy (Deletes ephemeral snapshots/logs older than 7-14d)
-- Keeps permanent trades, fills, models, datasets, and risk audits intact!
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cleanup_ephemeral_market_data()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  deleted_count INTEGER := 0;
  step_count INTEGER := 0;
BEGIN
  DELETE FROM public.market_snapshots WHERE captured_at < NOW() - INTERVAL '48 hours';
  GET DIAGNOSTICS step_count = ROW_COUNT;
  deleted_count := deleted_count + step_count;

  DELETE FROM public.liquidity_levels WHERE valid_from < NOW() - INTERVAL '7 days';
  GET DIAGNOSTICS step_count = ROW_COUNT;
  deleted_count := deleted_count + step_count;

  DELETE FROM public.position_management_events WHERE created_at < NOW() - INTERVAL '14 days';
  GET DIAGNOSTICS step_count = ROW_COUNT;
  deleted_count := deleted_count + step_count;

  DELETE FROM public.system_logs WHERE created_at < NOW() - INTERVAL '14 days' AND level IN ('DEBUG', 'INFO');
  GET DIAGNOSTICS step_count = ROW_COUNT;
  deleted_count := deleted_count + step_count;

  RETURN deleted_count;
END;
$$;

-- ------------------------------------------------------------------------------
-- Row Level Security (RLS) — Strict Secret Protection
-- Service Role bypasses RLS cleanly for backend engine & Next.js server routes.
-- Public/Anon clients are strictly denied from reading exchange_connections or
-- push_subscriptions or modifying engine state directly.
-- ------------------------------------------------------------------------------
ALTER TABLE public.accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.exchange_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.engine_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.engine_status ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.market_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.liquidity_levels ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.signals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.positions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fills ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trade_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.execution_costs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.risk_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.strategy_metrics ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ml_features ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ml_datasets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ml_models ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ml_training_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.push_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.system_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.position_management_events ENABLE ROW LEVEL SECURITY;

-- Explicitly deny anon/authenticated access to sensitive tables
REVOKE ALL ON public.exchange_connections FROM anon, authenticated;
REVOKE ALL ON public.push_subscriptions FROM anon, authenticated;
REVOKE ALL ON public.system_logs FROM anon, authenticated;

-- Allow authenticated dashboard users read-only access to non-secret telemetry
DROP POLICY IF EXISTS "authenticated_read_accounts" ON public.accounts;
CREATE POLICY "authenticated_read_accounts" ON public.accounts FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "authenticated_read_engine_status" ON public.engine_status;
CREATE POLICY "authenticated_read_engine_status" ON public.engine_status FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "authenticated_read_engine_settings" ON public.engine_settings;
CREATE POLICY "authenticated_read_engine_settings" ON public.engine_settings FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "authenticated_read_market_snapshots" ON public.market_snapshots;
CREATE POLICY "authenticated_read_market_snapshots" ON public.market_snapshots FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "authenticated_read_signals" ON public.signals;
CREATE POLICY "authenticated_read_signals" ON public.signals FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "authenticated_read_positions" ON public.positions;
CREATE POLICY "authenticated_read_positions" ON public.positions FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "authenticated_read_orders" ON public.orders;
CREATE POLICY "authenticated_read_orders" ON public.orders FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "authenticated_read_fills" ON public.fills;
CREATE POLICY "authenticated_read_fills" ON public.fills FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "authenticated_read_trade_history" ON public.trade_history;
CREATE POLICY "authenticated_read_trade_history" ON public.trade_history FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "authenticated_read_risk_events" ON public.risk_events;
CREATE POLICY "authenticated_read_risk_events" ON public.risk_events FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "authenticated_read_strategy_metrics" ON public.strategy_metrics;
CREATE POLICY "authenticated_read_strategy_metrics" ON public.strategy_metrics FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "authenticated_read_ml_training_runs" ON public.ml_training_runs;
CREATE POLICY "authenticated_read_ml_training_runs" ON public.ml_training_runs FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "authenticated_read_notifications" ON public.notifications;
CREATE POLICY "authenticated_read_notifications" ON public.notifications FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "authenticated_read_position_management_events" ON public.position_management_events;
CREATE POLICY "authenticated_read_position_management_events" ON public.position_management_events FOR SELECT TO authenticated USING (true);

-- Safe view for ml_models without leaking anything sensitive
CREATE OR REPLACE VIEW public.ml_models_summary
WITH (security_invoker = true) AS
SELECT id, version, algorithm, is_active, is_champion, accuracy, precision_score, recall_score, f1_score, roc_auc, brier_score, ece_calibration, oos_profit_factor, oos_expected_value, drift_psi, promoted_at, created_at
FROM public.ml_models;

-- Seed default engine_settings row idempotently
INSERT INTO public.engine_settings (profile_name)
VALUES ('default')
ON CONFLICT (profile_name) DO NOTHING;
