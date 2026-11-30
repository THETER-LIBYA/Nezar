import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { parseBinanceVisionZipCsv } from '@/engine/data/binance-public-data';
import { extractMLFeatures, FEATURE_NAMES, vectorToArray } from '@/engine/ml/features';
import { fitPlattScaler } from '@/engine/ml/gbdt';
import { computeClassificationMetrics, computePSI } from '@/engine/ml/metrics';
import {
  assertNoTemporalLeakage,
  buildLabeledSamplesFromCandles,
  purgedWalkForwardSplit,
  runWalkForwardTraining,
  type LabeledSample,
} from '@/engine/ml/trainer';
import type { Candle, LiquidityMap, OrderFlowMetrics } from '@/engine/types';

function makeDeterministicSamples(count: number): LabeledSample[] {
  const baseTs = 1_700_000_000_000;
  const out: LabeledSample[] = [];
  for (let i = 0; i < count; i++) {
    const edge = (i % 5) - 2;
    const f0 = edge * 0.4 + (i % 2 === 0 ? 0.15 : -0.15);
    const f1 = edge * 0.35;
    const label: 0 | 1 = f0 + f1 * 0.8 > 0.1 ? 1 : 0;
    const features = new Array<number>(FEATURE_NAMES.length).fill(0);
    features[0] = f0;
    features[1] = f1;
    features[9] = label === 1 ? 0.35 : -0.25;
    out.push({
      symbol: 'BTCUSDT',
      timestamp: baseTs + i * 60_000,
      features,
      label,
      realizedR: label === 1 ? 1.5 : -1.0,
    });
  }
  return out;
}

function buildMinimalPkzip(fileName: string, content: Buffer, compressionMethod: 0 | 8): Buffer {
  const nameBuf = Buffer.from(fileName, 'utf8');
  const payload = compressionMethod === 8 ? zlib.deflateRawSync(content) : content;
  const header = Buffer.alloc(30 + nameBuf.length);
  header.writeUInt32LE(0x04034b50, 0); // local file header signature
  header.writeUInt16LE(20, 4); // version needed
  header.writeUInt16LE(0, 6); // flags
  header.writeUInt16LE(compressionMethod, 8);
  header.writeUInt16LE(0, 10);
  header.writeUInt16LE(0, 12);
  header.writeUInt32LE(0, 14); // crc32 ignored by parser
  header.writeUInt32LE(payload.length, 18);
  header.writeUInt32LE(content.length, 22);
  header.writeUInt16LE(nameBuf.length, 26);
  header.writeUInt16LE(0, 28);
  nameBuf.copy(header, 30);
  return Buffer.concat([header, payload]);
}

describe('Machine Learning Pipeline: Features, Historical ZIP CSV, Anti-Leakage, Calibration & Promotion', () => {
  it('extracts exactly 24 finite features and ignores unclosed candles to guarantee zero lookahead bias', () => {
    const closed: Candle[] = Array.from({ length: 40 }, (_, i) => ({
      openTime: i * 60_000,
      closeTime: (i + 1) * 60_000 - 1,
      open: 100,
      high: 101,
      low: 99,
      close: 100.5,
      volume: 100,
      quoteVolume: 10050,
      trades: 10,
      takerBuyBaseVolume: 55,
      takerBuyQuoteVolume: 5527,
      isClosed: true,
    }));

    const unclosedSpike: Candle = {
      openTime: 40 * 60_000,
      closeTime: 41 * 60_000 - 1,
      open: 100.5,
      high: 999,
      low: 10,
      close: 500,
      volume: 999999,
      quoteVolume: 999999,
      trades: 1000,
      takerBuyBaseVolume: 999999,
      takerBuyQuoteVolume: 999999,
      isClosed: false,
    };

    const liqMap: LiquidityMap = {
      symbol: 'BTCUSDT',
      vwap: 100,
      pdh: null,
      pdl: null,
      asianHigh: null,
      asianLow: null,
      levels: [],
      atr1m: 1,
      atr15m: 3,
      regime: 'RANGING',
      trend15m: 'NEUTRAL',
      trend1h: 'NEUTRAL',
      computedAt: 0,
    };
    const flow: OrderFlowMetrics = {
      symbol: 'BTCUSDT',
      windowMs: 60_000,
      aggressiveBuyVolume: 1000,
      aggressiveSellVolume: 900,
      volumeDelta: 100,
      tradeImbalance: 0.05,
      spreadBps: 1,
      orderbookImbalanceL5: 0.1,
      orderbookImbalanceL20: 0.1,
      bidDepthNotional: 50000,
      askDepthNotional: 50000,
      depthChangeRatio: 0,
      bidWalls: [],
      askWalls: [],
      suddenLiquidityRemoval: false,
      largeTradesCount: 0,
      absorptionScore: 0,
      marketImpactBpsPer10k: 1,
      priceResponseRatio: 0,
      capturedAt: 0,
    };

    const fWithoutUnclosed = extractMLFeatures({
      candles1m: closed,
      candles5m: closed,
      candles15m: closed,
      liquidityMap: liqMap,
      orderflow: flow,
      fundingRate: 0.0001,
      openInterestChangePct: 0.2,
      estimatedCostBps: 10,
      sweepDetected: 0,
      reclaimConfirmed: 0,
    });

    const fWithUnclosed = extractMLFeatures({
      candles1m: [...closed, unclosedSpike],
      candles5m: closed,
      candles15m: closed,
      liquidityMap: liqMap,
      orderflow: flow,
      fundingRate: 0.0001,
      openInterestChangePct: 0.2,
      estimatedCostBps: 10,
      sweepDetected: 0,
      reclaimConfirmed: 0,
    });

    expect(fWithUnclosed).toEqual(fWithoutUnclosed);
    const arr = vectorToArray(fWithoutUnclosed);
    expect(arr).toHaveLength(24);
    expect(FEATURE_NAMES).toHaveLength(24);
    expect(arr.every((v) => Number.isFinite(v))).toBe(true);
  });

  it('parses Binance Public Data Vision ZIP CSV archives (stored and deflate-compressed)', () => {
    const csv = [
      'open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore',
      '1700000000000,36000.5,36050.0,35980.0,36025.0,120.5,1700000059999,4338000,450,70.2,2528000,0',
      '1700000060000,36025.0,36060.0,36010.0,36045.0,95.0,1700000119999,3424000,380,50.0,1802000,0',
    ].join('\n');

    const deflateZip = buildMinimalPkzip('BTCUSDT-1m.csv', Buffer.from(csv, 'utf8'), 8);
    const parsedDeflate = parseBinanceVisionZipCsv(deflateZip);
    expect(parsedDeflate).toHaveLength(2);
    expect(parsedDeflate[0].close).toBe(36025);
    expect(parsedDeflate[1].takerBuyBaseVolume).toBe(50);

    const storedZip = buildMinimalPkzip('BTCUSDT-1m.csv', Buffer.from(csv, 'utf8'), 0);
    const parsedStored = parseBinanceVisionZipCsv(storedZip);
    expect(parsedStored).toHaveLength(2);
  });

  it('builds chronologically ordered leak-free labeled samples from 1m/5m/15m candles', () => {
    const baseTs = 1_700_000_000_000;
    const makeSeries = (count: number, stepMs: number): Candle[] =>
      Array.from({ length: count }, (_, i) => {
        const wave = Math.sin(i * 0.45) * 1.2 + i * 0.05;
        const open = 100 + wave;
        const close = open + (i % 2 === 0 ? 0.35 : -0.25);
        return {
          openTime: baseTs + i * stepMs,
          closeTime: baseTs + (i + 1) * stepMs - 1,
          open,
          high: Math.max(open, close) + 0.4,
          low: Math.min(open, close) - 0.4,
          close,
          volume: i % 4 === 0 ? 2200 : 1000,
          quoteVolume: 100_000,
          trades: 50,
          takerBuyBaseVolume: i % 2 === 0 ? 1400 : 400,
          takerBuyQuoteVolume: 50_000,
          isClosed: true,
        };
      });

    const c1m = makeSeries(240, 60_000);
    const c5m = makeSeries(60, 300_000);
    const c15m = makeSeries(30, 900_000);

    const built = buildLabeledSamplesFromCandles('BTCUSDT', c1m, c5m, c15m);
    expect(built.length).toBeGreaterThan(20);
    for (let i = 1; i < built.length; i++) {
      expect(built[i].timestamp).toBeGreaterThan(built[i - 1].timestamp);
      expect(built[i].features).toHaveLength(24);
      expect(built[i].label === 0 || built[i].label === 1).toBe(true);
    }
  });

  it('enforces strict temporal order, purge/embargo gaps, Platt scaling, and champion-challenger gating', () => {
    const samples = makeDeterministicSamples(140);
    const folds = purgedWalkForwardSplit(samples, 4, 5, 5);
    expect(folds.length).toBeGreaterThanOrEqual(3);

    const check = assertNoTemporalLeakage(samples, folds);
    expect(check.leakageCheckPassed).toBe(true);
    expect(check.lookaheadCheckPassed).toBe(true);

    // First champion succeeds
    const initial = runWalkForwardTraining({
      samples,
      candidateVersion: 'gbdt-test-v1',
    });
    expect(initial.leakageCheckPassed).toBe(true);
    expect(initial.oosMetrics.rocAuc).toBeGreaterThan(0.7);
    expect(initial.oosMetrics.brierScore).toBeLessThan(0.25);
    expect(initial.promoted).toBe(true);

    // Candidate must be rejected if an unbeatable active champion is present
    const rejectedVsStrongChamp = runWalkForwardTraining({
      samples,
      candidateVersion: 'gbdt-test-v2',
      championMetrics: {
        accuracy: 0.99,
        precision: 0.99,
        recall: 0.99,
        f1: 0.99,
        rocAuc: 0.99,
        brierScore: 0.01,
        eceCalibration: 0.005,
        oosProfitFactor: 10.0,
        oosExpectedValue: 2.0,
        maxDrawdownPct: 0,
      },
    });
    expect(rejectedVsStrongChamp.promoted).toBe(false);
    expect(rejectedVsStrongChamp.decisionReason).toContain('Retained existing champion');

    const platt = fitPlattScaler([-2, -1, 1, 2], [0, 0, 1, 1]);
    expect(platt.a).toBeGreaterThan(0);

    const report = computeClassificationMetrics([0, 0, 1, 1], [0.1, 0.2, 0.85, 0.9], [-1, -1, 1.5, 1.5]);
    expect(report.rocAuc).toBe(1);
    expect(report.brierScore).toBeLessThan(0.05);

    const stablePsi = computePSI([1, 2, 3, 4, 5, 1, 2, 3, 4, 5], [1, 2, 3, 4, 5, 1, 2, 3, 4, 5]);
    expect(stablePsi).toBeLessThan(0.05);
  });
});
