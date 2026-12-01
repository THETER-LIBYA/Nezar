import type { EngineSettings } from '../types';

/**
 * Single Source of Truth for NIZAR QUANT SCALPER trading, risk, ML, and backtest defaults.
 * All live loops, ML evaluation metrics, historical backtests, and paper replays MUST reference these exact values.
 */
export const CANONICAL_ENGINE_SETTINGS: Readonly<EngineSettings> = Object.freeze({
  tradingEnabled: false,
  maxRiskPerTradePct: 0.8,
  maxDailyLossPct: 3.0,
  maxOpenPositions: 2,
  maxAggregateExposurePct: 200,
  maxLeveragePolicy: 20,
  consecutiveLossLimit: 3,
  cooldownMinutes: 15,
  minMlProbability: 0.56,
  minNetRr: 1.4,
  momentumVolumeRatio: 1.3,
  timeStopSeconds: 240,
  enableMomentumHarvest: true,
  enableLiquidityReversal: true,
  preferLowNominalPrice: true,
  staleDataThresholdMs: 3500,
  emergencyStop: false,
});

export function resolveCanonicalSettings(overrides?: Partial<EngineSettings>): EngineSettings {
  return {
    ...CANONICAL_ENGINE_SETTINGS,
    ...overrides,
  };
}
