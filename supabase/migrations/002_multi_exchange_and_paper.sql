-- ==============================================================================
-- NIZAR QUANT SCALPER — Multi-Exchange & Autonomous Paper Trading Migration (002)
-- Idempotent & Strictly Additive: preserves 100% of existing Binance data & config.
-- ==============================================================================

-- 1. Add canonical exchange_id ('binance' | 'mexc') defaulting to 'binance'
ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS exchange_id TEXT NOT NULL DEFAULT 'binance';
ALTER TABLE public.exchange_connections ADD COLUMN IF NOT EXISTS exchange_id TEXT NOT NULL DEFAULT 'binance';
ALTER TABLE public.exchange_connections ADD COLUMN IF NOT EXISTS capabilities JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.engine_settings ADD COLUMN IF NOT EXISTS exchange_id TEXT NOT NULL DEFAULT 'binance';
ALTER TABLE public.engine_status ADD COLUMN IF NOT EXISTS exchange_id TEXT NOT NULL DEFAULT 'binance';
ALTER TABLE public.engine_status ADD COLUMN IF NOT EXISTS paper_trading_active BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE public.engine_status ADD COLUMN IF NOT EXISTS capabilities JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.engine_status ADD COLUMN IF NOT EXISTS ml_status JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.market_snapshots ADD COLUMN IF NOT EXISTS exchange_id TEXT NOT NULL DEFAULT 'binance';
ALTER TABLE public.market_snapshots ADD COLUMN IF NOT EXISTS contract_size NUMERIC(24, 10) NOT NULL DEFAULT 1;
ALTER TABLE public.liquidity_levels ADD COLUMN IF NOT EXISTS exchange_id TEXT NOT NULL DEFAULT 'binance';
ALTER TABLE public.signals ADD COLUMN IF NOT EXISTS exchange_id TEXT NOT NULL DEFAULT 'binance';
ALTER TABLE public.positions ADD COLUMN IF NOT EXISTS exchange_id TEXT NOT NULL DEFAULT 'binance';
ALTER TABLE public.positions ADD COLUMN IF NOT EXISTS contract_size NUMERIC(24, 10) NOT NULL DEFAULT 1;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS exchange_id TEXT NOT NULL DEFAULT 'binance';
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS exchange_order_id TEXT;
ALTER TABLE public.fills ADD COLUMN IF NOT EXISTS exchange_id TEXT NOT NULL DEFAULT 'binance';
ALTER TABLE public.trade_history ADD COLUMN IF NOT EXISTS exchange_id TEXT NOT NULL DEFAULT 'binance';
ALTER TABLE public.trade_history ADD COLUMN IF NOT EXISTS contract_size NUMERIC(24, 10) NOT NULL DEFAULT 1;
ALTER TABLE public.execution_costs ADD COLUMN IF NOT EXISTS exchange_id TEXT NOT NULL DEFAULT 'binance';
ALTER TABLE public.risk_events ADD COLUMN IF NOT EXISTS exchange_id TEXT NOT NULL DEFAULT 'binance';
ALTER TABLE public.strategy_metrics ADD COLUMN IF NOT EXISTS exchange_id TEXT NOT NULL DEFAULT 'binance';
ALTER TABLE public.strategy_metrics ADD COLUMN IF NOT EXISTS trading_mode TEXT NOT NULL DEFAULT 'LIVE';
ALTER TABLE public.ml_features ADD COLUMN IF NOT EXISTS exchange_id TEXT NOT NULL DEFAULT 'binance';
ALTER TABLE public.ml_datasets ADD COLUMN IF NOT EXISTS exchange_id TEXT NOT NULL DEFAULT 'binance';
ALTER TABLE public.ml_models ADD COLUMN IF NOT EXISTS exchange_id TEXT NOT NULL DEFAULT 'binance';
ALTER TABLE public.ml_training_runs ADD COLUMN IF NOT EXISTS exchange_id TEXT NOT NULL DEFAULT 'binance';
ALTER TABLE public.ml_training_runs ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'COMPLETED';
ALTER TABLE public.notifications ADD COLUMN IF NOT EXISTS exchange_id TEXT NOT NULL DEFAULT 'binance';
ALTER TABLE public.system_logs ADD COLUMN IF NOT EXISTS exchange_id TEXT NOT NULL DEFAULT 'binance';
ALTER TABLE public.position_management_events ADD COLUMN IF NOT EXISTS exchange_id TEXT NOT NULL DEFAULT 'binance';

-- Backfill exchange_id cleanly for any pre-existing Binance rows
UPDATE public.accounts SET exchange_id = 'binance' WHERE exchange_id IS NULL OR exchange_id = '';
UPDATE public.exchange_connections SET exchange_id = 'binance' WHERE exchange_id IS NULL OR exchange_id = '';

-- 2. Upgrade unique constraints cleanly so Binance & MEXC never collide
ALTER TABLE public.accounts DROP CONSTRAINT IF EXISTS accounts_account_label_key;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'accounts_exchange_label_unique') THEN
    ALTER TABLE public.accounts ADD CONSTRAINT accounts_exchange_label_unique UNIQUE (exchange_id, account_label);
  END IF;
END $$;

ALTER TABLE public.engine_settings DROP CONSTRAINT IF EXISTS engine_settings_profile_name_key;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'engine_settings_exchange_profile_unique') THEN
    ALTER TABLE public.engine_settings ADD CONSTRAINT engine_settings_exchange_profile_unique UNIQUE (exchange_id, profile_name);
  END IF;
END $$;

DO $$
DECLARE
  old_constraint RECORD;
BEGIN
  FOR old_constraint IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.strategy_metrics'::regclass
      AND contype = 'u'
      AND conname <> 'strategy_metrics_exchange_mode_unique'
  LOOP
    EXECUTE format('ALTER TABLE public.strategy_metrics DROP CONSTRAINT IF EXISTS %I', old_constraint.conname);
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'strategy_metrics_exchange_mode_unique') THEN
    ALTER TABLE public.strategy_metrics ADD CONSTRAINT strategy_metrics_exchange_mode_unique UNIQUE (exchange_id, trading_mode, window_label, strategy, symbol, market_regime);
  END IF;
END $$;

ALTER TABLE public.fills DROP CONSTRAINT IF EXISTS fills_symbol_binance_trade_id_key;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fills_exchange_symbol_trade_unique') THEN
    ALTER TABLE public.fills ADD CONSTRAINT fills_exchange_symbol_trade_unique UNIQUE (exchange_id, symbol, binance_trade_id);
  END IF;
END $$;

ALTER TABLE public.ml_features DROP CONSTRAINT IF EXISTS ml_features_symbol_candle_close_time_strategy_direction_key;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ml_features_exchange_unique') THEN
    ALTER TABLE public.ml_features ADD CONSTRAINT ml_features_exchange_unique UNIQUE (exchange_id, symbol, candle_close_time, strategy, direction);
  END IF;
END $$;

-- 3. Composite Exchange + Symbol + Time Indexes for fast isolated queries
CREATE INDEX IF NOT EXISTS idx_engine_status_exchange_hb ON public.engine_status (exchange_id, heartbeat_at DESC);
CREATE INDEX IF NOT EXISTS idx_exchange_conn_active ON public.exchange_connections (exchange_id, is_active, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_market_snapshots_ex_sym_time ON public.market_snapshots (exchange_id, symbol, captured_at DESC);
CREATE INDEX IF NOT EXISTS idx_liquidity_levels_ex_sym ON public.liquidity_levels (exchange_id, symbol, swept, valid_from DESC);
CREATE INDEX IF NOT EXISTS idx_signals_ex_created ON public.signals (exchange_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_positions_ex_status ON public.positions (exchange_id, status, symbol);
CREATE INDEX IF NOT EXISTS idx_orders_ex_sym ON public.orders (exchange_id, symbol, submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_trade_history_ex_closed ON public.trade_history (exchange_id, closed_at DESC);
CREATE INDEX IF NOT EXISTS idx_risk_events_ex_created ON public.risk_events (exchange_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ml_features_ex_labeled ON public.ml_features (exchange_id, label, candle_close_time DESC);
CREATE INDEX IF NOT EXISTS idx_ml_models_ex_active ON public.ml_models (exchange_id, is_active, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ml_runs_ex_completed ON public.ml_training_runs (exchange_id, completed_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_ex_created ON public.notifications (exchange_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pos_mgmt_ex_created ON public.position_management_events (exchange_id, symbol, created_at DESC);

-- 4. Isolated Autonomous Paper Trading Tables (NEVER mixed with Live accounts/trades)
CREATE TABLE IF NOT EXISTS public.paper_accounts (
  exchange_id TEXT PRIMARY KEY CHECK (exchange_id IN ('binance', 'mexc')),
  initial_balance NUMERIC(24, 8) NOT NULL DEFAULT 1000,
  wallet_balance NUMERIC(24, 8) NOT NULL DEFAULT 1000,
  available_balance NUMERIC(24, 8) NOT NULL DEFAULT 1000,
  realized_pnl NUMERIC(24, 8) NOT NULL DEFAULT 0,
  unrealized_pnl NUMERIC(24, 8) NOT NULL DEFAULT 0,
  total_commission NUMERIC(24, 8) NOT NULL DEFAULT 0,
  trades_count INTEGER NOT NULL DEFAULT 0,
  wins_count INTEGER NOT NULL DEFAULT 0,
  losses_count INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.paper_accounts ADD COLUMN IF NOT EXISTS unrealized_pnl NUMERIC(24, 8) NOT NULL DEFAULT 0;

DROP TRIGGER IF EXISTS trg_paper_accounts_updated_at ON public.paper_accounts;
CREATE TRIGGER trg_paper_accounts_updated_at
BEFORE UPDATE ON public.paper_accounts
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE IF NOT EXISTS public.paper_positions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  exchange_id TEXT NOT NULL CHECK (exchange_id IN ('binance', 'mexc')),
  symbol TEXT NOT NULL,
  strategy TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('LONG', 'SHORT')),
  contract_size NUMERIC(24, 10) NOT NULL DEFAULT 1,
  quantity NUMERIC(24, 10) NOT NULL,
  entry_price NUMERIC(24, 10) NOT NULL,
  mark_price NUMERIC(24, 10) NOT NULL,
  stop_loss_price NUMERIC(24, 10) NOT NULL,
  take_profit_1_price NUMERIC(24, 10) NOT NULL,
  take_profit_2_price NUMERIC(24, 10) NOT NULL,
  tp1_filled BOOLEAN NOT NULL DEFAULT FALSE,
  leverage INTEGER NOT NULL DEFAULT 10,
  initial_margin NUMERIC(24, 8) NOT NULL DEFAULT 0,
  unrealized_pnl NUMERIC(24, 8) NOT NULL DEFAULT 0,
  peak_net_pnl NUMERIC(24, 8) NOT NULL DEFAULT 0,
  trailing_floor_net_pnl NUMERIC(24, 8),
  signal_id UUID,
  model_version TEXT,
  ml_predicted_prob NUMERIC(6, 5),
  market_regime TEXT,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED')),
  opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_paper_positions_ex_status ON public.paper_positions (exchange_id, status, symbol);

CREATE TABLE IF NOT EXISTS public.paper_trades (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  exchange_id TEXT NOT NULL CHECK (exchange_id IN ('binance', 'mexc')),
  symbol TEXT NOT NULL,
  strategy TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('LONG', 'SHORT')),
  contract_size NUMERIC(24, 10) NOT NULL DEFAULT 1,
  quantity NUMERIC(24, 10) NOT NULL,
  leverage INTEGER NOT NULL DEFAULT 10,
  entry_price NUMERIC(24, 10) NOT NULL,
  exit_price NUMERIC(24, 10) NOT NULL,
  gross_pnl NUMERIC(24, 8) NOT NULL,
  total_commission NUMERIC(24, 8) NOT NULL DEFAULT 0,
  net_pnl NUMERIC(24, 8) NOT NULL,
  r_multiple NUMERIC(8, 4) NOT NULL DEFAULT 0,
  exit_reason TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('WIN', 'LOSS', 'BREAKEVEN')),
  market_regime TEXT,
  ml_predicted_prob NUMERIC(6, 5),
  model_version TEXT,
  opened_at TIMESTAMPTZ NOT NULL,
  closed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_paper_trades_ex_closed ON public.paper_trades (exchange_id, closed_at DESC);

ALTER TABLE public.paper_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paper_positions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paper_trades ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "authenticated_read_paper_accounts" ON public.paper_accounts;
CREATE POLICY "authenticated_read_paper_accounts" ON public.paper_accounts FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "authenticated_read_paper_positions" ON public.paper_positions;
CREATE POLICY "authenticated_read_paper_positions" ON public.paper_positions FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "authenticated_read_paper_trades" ON public.paper_trades;
CREATE POLICY "authenticated_read_paper_trades" ON public.paper_trades FOR SELECT TO authenticated USING (true);

-- Seed isolated paper accounts and default settings for Binance and MEXC idempotently
INSERT INTO public.paper_accounts (exchange_id, initial_balance, wallet_balance, available_balance)
VALUES ('binance', 1000, 1000, 1000), ('mexc', 1000, 1000, 1000)
ON CONFLICT (exchange_id) DO NOTHING;

INSERT INTO public.engine_settings (exchange_id, profile_name)
VALUES ('binance', 'default'), ('mexc', 'default')
ON CONFLICT (exchange_id, profile_name) DO NOTHING;

-- Update summary view cleanly (DROP first because PostgreSQL forbids inserting columns mid-view via OR REPLACE)
DROP VIEW IF EXISTS public.ml_models_summary;
CREATE VIEW public.ml_models_summary
WITH (security_invoker = true) AS
SELECT id, exchange_id, version, algorithm, is_active, is_champion, accuracy, precision_score, recall_score, f1_score, roc_auc, brier_score, ece_calibration, oos_profit_factor, oos_expected_value, drift_psi, promoted_at, created_at
FROM public.ml_models;

-- 5. Bounded Data Retention Cleanup (keeps trades, fills, models, datasets, risk_events forever)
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
  DELETE FROM public.market_snapshots WHERE captured_at < NOW() - INTERVAL '24 hours';
  GET DIAGNOSTICS step_count = ROW_COUNT;
  deleted_count := deleted_count + step_count;

  DELETE FROM public.liquidity_levels WHERE valid_from < NOW() - INTERVAL '7 days';
  GET DIAGNOSTICS step_count = ROW_COUNT;
  deleted_count := deleted_count + step_count;

  DELETE FROM public.signals WHERE created_at < NOW() - INTERVAL '7 days' AND status IN ('CANDIDATE', 'EXPIRED', 'REJECTED_RISK', 'REJECTED_ML');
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
