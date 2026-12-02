import type { ContractSpec, LeverageBracket } from '../types';

export function getContractMultiplier(spec?: Pick<ContractSpec, 'contractSize'>): number {
  return spec?.contractSize && Number.isFinite(spec.contractSize) && spec.contractSize > 0
    ? spec.contractSize
    : 1;
}

function decimalPlaces(stepStr: string): number {
  const normalized = stepStr.trim();
  const dot = normalized.indexOf('.');
  if (dot === -1) return 0;
  const trimmed = normalized.replace(/0+$/, '');
  const idx = trimmed.indexOf('.');
  if (idx === -1) return 0;
  return trimmed.length - idx - 1;
}

export function roundToTick(price: number, tickSizeStr: string, mode: 'nearest' | 'floor' | 'ceil' = 'nearest'): number {
  const tick = Number(tickSizeStr);
  if (!Number.isFinite(tick) || tick <= 0 || !Number.isFinite(price)) return price;

  const decimals = decimalPlaces(tickSizeStr);
  const scale = Math.pow(10, decimals);
  const scaledPrice = price * scale;
  const scaledTick = Math.round(tick * scale);

  if (scaledTick <= 0) {
    return Number(price.toFixed(decimals));
  }

  let steps: number;
  if (mode === 'floor') {
    steps = Math.floor((scaledPrice + 1e-9) / scaledTick);
  } else if (mode === 'ceil') {
    steps = Math.ceil((scaledPrice - 1e-9) / scaledTick);
  } else {
    steps = Math.round(scaledPrice / scaledTick);
  }

  return Number(((steps * scaledTick) / scale).toFixed(decimals));
}

export function floorToStep(qty: number, stepSizeStr: string): number {
  const step = Number(stepSizeStr);
  if (!Number.isFinite(step) || step <= 0 || !Number.isFinite(qty) || qty <= 0) return 0;

  const decimals = decimalPlaces(stepSizeStr);
  const scale = Math.pow(10, decimals);
  const scaledQty = qty * scale;
  const scaledStep = Math.round(step * scale);

  if (scaledStep <= 0) return 0;

  const steps = Math.floor((scaledQty + 1e-9) / scaledStep);
  return Number(((steps * scaledStep) / scale).toFixed(decimals));
}

export function formatByStep(value: number, stepSizeStr: string): string {
  const decimals = decimalPlaces(stepSizeStr);
  return value.toFixed(decimals);
}

export function getBracketForNotional(
  brackets: LeverageBracket[],
  notional: number
): LeverageBracket {
  if (!brackets || brackets.length === 0) {
    return {
      bracket: 1,
      initialLeverage: 20,
      notionalCap: 50000,
      notionalFloor: 0,
      maintMarginRatio: 0.005,
      cum: 0,
    };
  }
  const sorted = [...brackets].sort((a, b) => a.notionalFloor - b.notionalFloor);
  for (const b of sorted) {
    if (notional >= b.notionalFloor && notional <= b.notionalCap) {
      return b;
    }
  }
  return sorted[sorted.length - 1];
}

export function validateOrderFilters(
  spec: ContractSpec,
  quantity: number,
  price: number,
  isMarketOrder: boolean
): { valid: boolean; reason?: string; adjustedQty: number; adjustedPrice: number } {
  const stepStr = isMarketOrder && spec.marketStepSize > 0 ? String(spec.marketStepSize) : spec.stepSizeStr;
  const minQty = isMarketOrder && spec.marketMinQty > 0 ? spec.marketMinQty : spec.minQty;

  const adjustedQty = floorToStep(quantity, stepStr);
  const adjustedPrice = roundToTick(price, spec.tickSizeStr, 'nearest');

  if (adjustedQty <= 0 || adjustedQty < minQty) {
    return {
      valid: false,
      reason: `Quantity ${adjustedQty} below contract minQty ${minQty}`,
      adjustedQty,
      adjustedPrice,
    };
  }

  if (spec.maxQty > 0 && adjustedQty > spec.maxQty) {
    return {
      valid: false,
      reason: `Quantity ${adjustedQty} exceeds contract maxQty ${spec.maxQty}`,
      adjustedQty,
      adjustedPrice,
    };
  }

  const notional = adjustedQty * getContractMultiplier(spec) * adjustedPrice;
  if (notional < spec.minNotional) {
    return {
      valid: false,
      reason: `Order notional ${notional.toFixed(4)} below contract minNotional ${spec.minNotional}`,
      adjustedQty,
      adjustedPrice,
    };
  }

  return {
    valid: true,
    adjustedQty,
    adjustedPrice,
  };
}

export function estimateIsolatedLiquidationPrice(
  direction: 'LONG' | 'SHORT',
  entryPrice: number,
  leverage: number,
  maintMarginRatio: number
): number {
  if (entryPrice <= 0 || leverage <= 0) return 0;
  const initMarginRatio = 1 / leverage;
  if (direction === 'LONG') {
    return Math.max(0, entryPrice * (1 - initMarginRatio + maintMarginRatio));
  }
  return entryPrice * (1 + initMarginRatio - maintMarginRatio);
}
