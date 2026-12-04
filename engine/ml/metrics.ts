import { CANONICAL_ENGINE_SETTINGS } from '../config/defaults';

export interface ClassificationReport {
  accuracy: number;
  precision: number;
  recall: number;
  f1: number;
  rocAuc: number;
  brierScore: number;
  eceCalibration: number;
  oosProfitFactor: number;
  oosExpectedValue: number;
  maxDrawdownPct: number;
}

export function computeClassificationMetrics(
  yTrue: number[],
  yProb: number[],
  realizedReturnsR: number[],
  threshold = CANONICAL_ENGINE_SETTINGS.minMlProbability
): ClassificationReport {
  const n = yTrue.length;
  if (n === 0) {
    return {
      accuracy: 0,
      precision: 0,
      recall: 0,
      f1: 0,
      rocAuc: 0.5,
      brierScore: 0.25,
      eceCalibration: 0,
      oosProfitFactor: 0,
      oosExpectedValue: 0,
      maxDrawdownPct: 0,
    };
  }

  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  let brierSum = 0;

  let grossProfit = 0;
  let grossLoss = 0;
  let equity = 100;
  let peak = 100;
  let maxDd = 0;
  let takenTrades = 0;
  let netRTotal = 0;

  for (let i = 0; i < n; i++) {
    const actual = yTrue[i];
    const prob = yProb[i];
    const pred = prob >= threshold ? 1 : 0;

    if (pred === 1 && actual === 1) tp++;
    else if (pred === 1 && actual === 0) fp++;
    else if (pred === 0 && actual === 0) tn++;
    else fn++;

    brierSum += Math.pow(prob - actual, 2);

    if (pred === 1) {
      takenTrades++;
      const r = realizedReturnsR[i] ?? (actual === 1 ? 1.2 : -1.0);
      netRTotal += r;
      if (r > 0) grossProfit += r;
      else grossLoss += Math.abs(r);

      equity *= 1 + r * 0.008; // 0.8% risk unit simulation for OOS curve
      if (equity > peak) peak = equity;
      const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
      if (dd > maxDd) maxDd = dd;
    }
  }

  const accuracy = (tp + tn) / n;
  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const brierScore = brierSum / n;
  const rocAuc = computeRocAuc(yTrue, yProb);
  const eceCalibration = computeECE(yTrue, yProb, 10);
  const oosProfitFactor =
    grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 5.0 : 0;
  const oosExpectedValue = takenTrades > 0 ? netRTotal / takenTrades : 0;

  return {
    accuracy: Number(accuracy.toFixed(4)),
    precision: Number(precision.toFixed(4)),
    recall: Number(recall.toFixed(4)),
    f1: Number(f1.toFixed(4)),
    rocAuc: Number(rocAuc.toFixed(4)),
    brierScore: Number(brierScore.toFixed(4)),
    eceCalibration: Number(eceCalibration.toFixed(4)),
    oosProfitFactor: Number(oosProfitFactor.toFixed(4)),
    oosExpectedValue: Number(oosExpectedValue.toFixed(4)),
    maxDrawdownPct: Number(maxDd.toFixed(4)),
  };
}

export function computeRocAuc(yTrue: number[], yProb: number[]): number {
  const pairs = yTrue.map((y, idx) => ({ y, p: yProb[idx] })).sort((a, b) => b.p - a.p);
  const totalPos = yTrue.filter((y) => y === 1).length;
  const totalNeg = yTrue.length - totalPos;
  if (totalPos === 0 || totalNeg === 0) return 0.5;

  let tp = 0;
  let fp = 0;
  let prevTpr = 0;
  let prevFpr = 0;
  let auc = 0;

  for (const item of pairs) {
    if (item.y === 1) tp++;
    else fp++;
    const tpr = tp / totalPos;
    const fpr = fp / totalNeg;
    auc += ((fpr - prevFpr) * (tpr + prevTpr)) / 2;
    prevTpr = tpr;
    prevFpr = fpr;
  }
  return Math.max(0, Math.min(1, auc));
}

export function computeECE(yTrue: number[], yProb: number[], numBins = 10): number {
  const n = yTrue.length;
  if (n === 0) return 0;
  let ece = 0;

  for (let b = 0; b < numBins; b++) {
    const low = b / numBins;
    const high = (b + 1) / numBins;
    const idxs: number[] = [];
    for (let i = 0; i < n; i++) {
      if (yProb[i] >= low && (b === numBins - 1 ? yProb[i] <= high : yProb[i] < high)) {
        idxs.push(i);
      }
    }
    if (idxs.length === 0) continue;
    const avgConf = idxs.reduce((s, i) => s + yProb[i], 0) / idxs.length;
    const avgAcc = idxs.reduce((s, i) => s + yTrue[i], 0) / idxs.length;
    ece += (idxs.length / n) * Math.abs(avgConf - avgAcc);
  }
  return ece;
}

/**
 * Population Stability Index (PSI) to detect distribution shift (Model Drift).
 * PSI < 0.1 = stable, 0.1-0.25 = moderate shift, > 0.25 = critical drift.
 */
export function computePSI(expected: number[], actual: number[], bins = 10): number {
  if (expected.length < 10 || actual.length < 10) return 0;
  const sorted = [...expected].sort((a, b) => a - b);
  const edges: number[] = [];
  for (let b = 1; b < bins; b++) {
    const idx = Math.min(sorted.length - 1, Math.floor((b / bins) * sorted.length));
    const edge = sorted[idx];
    if (edges.length === 0 || edge > edges[edges.length - 1]) {
      edges.push(edge);
    }
  }

  // Fallback to min/max bins if expected distribution collapses to identical values
  if (edges.length === 0) {
    return 0;
  }

  const bucketCount = edges.length + 1;
  const countInBucket = (arr: number[], b: number): number => {
    const low = b === 0 ? Number.NEGATIVE_INFINITY : edges[b - 1];
    const high = b === edges.length ? Number.POSITIVE_INFINITY : edges[b];
    return arr.filter((v) => v >= low && v < high).length;
  };

  let psi = 0;
  for (let b = 0; b < bucketCount; b++) {
    const expPct = Math.max(0.005, countInBucket(expected, b) / expected.length);
    const actPct = Math.max(0.005, countInBucket(actual, b) / actual.length);
    psi += (actPct - expPct) * Math.log(actPct / expPct);
  }
  return Number(Math.max(0, psi).toFixed(4));
}
