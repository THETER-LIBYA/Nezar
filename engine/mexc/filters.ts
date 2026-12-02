import type { ContractSpec, Timeframe } from '../types';

export function normalizeMexcSymbol(symbol: string): string {
  const clean = symbol.trim().toUpperCase();
  if (clean.includes('_')) return clean;
  if (clean.endsWith('USDT') && clean.length > 4) {
    return `${clean.slice(0, -4)}_USDT`;
  }
  return clean;
}

export function formatMexcStepString(unit: number | undefined, scale: number | undefined, fallback: string): string {
  if (unit && Number.isFinite(unit) && unit > 0) {
    if (scale !== undefined && scale >= 0 && scale <= 12) {
      return Number(unit).toFixed(scale);
    }
    return String(unit);
  }
  if (scale !== undefined && Number.isInteger(scale) && scale >= 0 && scale <= 12) {
    return scale === 0 ? '1' : `0.${'0'.repeat(scale - 1)}1`;
  }
  return fallback;
}

export function toMexcKlineInterval(interval: Timeframe): string {
  switch (interval) {
    case '1m':
      return 'Min1';
    case '5m':
      return 'Min5';
    case '15m':
      return 'Min15';
    case '1h':
      return 'Min60';
    case '1d':
      return 'Day1';
  }
}

export function fromMexcKlineInterval(interval: string): Timeframe {
  switch (interval) {
    case 'Min5':
      return '5m';
    case 'Min15':
      return '15m';
    case 'Min60':
      return '1h';
    case 'Day1':
      return '1d';
    default:
      return '1m';
  }
}

export interface RawMexcContractDetail {
  symbol: string;
  displayName?: string;
  baseCoin: string;
  quoteCoin: string;
  contractSize: number;
  minVol: number;
  maxVol: number;
  volScale?: number;
  priceScale?: number;
  volUnit?: number;
  priceUnit?: number;
  minLeverage?: number;
  maxLeverage: number;
  makerFeeRate?: number;
  takerFeeRate?: number;
  maintenanceMarginRate?: number;
  state: number; // 0 = Enabled
}

export function parseMexcContractSpec(raw: RawMexcContractDetail): ContractSpec {
  const tickSizeStr = formatMexcStepString(raw.priceUnit, raw.priceScale, '0.01');
  const stepSizeStr = formatMexcStepString(raw.volUnit ?? 1, raw.volScale ?? 0, '1');
  const minQty = Math.max(1, Number(raw.minVol || 1));
  const maxQty = Number(raw.maxVol || 1_000_000);
  const maintRate = Number(raw.maintenanceMarginRate ?? 0.005);
  const maxLev = Math.max(1, Number(raw.maxLeverage || 20));

  return {
    exchangeId: 'mexc',
    symbol: raw.symbol,
    baseAsset: raw.baseCoin,
    quoteAsset: raw.quoteCoin,
    contractType: 'PERPETUAL',
    status: raw.state === 0 ? 'TRADING' : 'CLOSE',
    contractSize: Number(raw.contractSize) > 0 ? Number(raw.contractSize) : 1,
    pricePrecision: raw.priceScale ?? 4,
    quantityPrecision: raw.volScale ?? 0,
    tickSize: Number(tickSizeStr),
    tickSizeStr,
    stepSize: Number(stepSizeStr),
    stepSizeStr,
    minQty,
    maxQty,
    marketStepSize: Number(stepSizeStr),
    marketMinQty: minQty,
    // MEXC validates by contract integer minVol; 1 USDT safety floor avoids zero-size dust
    minNotional: 1,
    makerCommissionRate: Number(raw.makerFeeRate ?? 0.0),
    takerCommissionRate: Number(raw.takerFeeRate ?? 0.0002),
    leverageBrackets: [
      {
        bracket: 1,
        initialLeverage: maxLev,
        notionalCap: 500_000,
        notionalFloor: 0,
        maintMarginRatio: maintRate,
        cum: 0,
      },
    ],
    maxLeverage: maxLev,
    fundingRate: 0,
    nextFundingTime: 0,
    updatedAt: Date.now(),
  };
}
