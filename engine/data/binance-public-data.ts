import zlib from 'node:zlib';
import type { Candle, ExchangeId, Timeframe } from '../types';
import { logEvent } from '../utils/logger';

export interface HistoricalKlineClient {
  exchangeId?: ExchangeId;
  getKlines(
    symbol: string,
    interval: Timeframe,
    limit?: number,
    startTime?: number,
    endTime?: number
  ): Promise<Candle[]>;
}

async function fetchPaginatedKlines(
  restClient: HistoricalKlineClient,
  symbol: string,
  interval: Timeframe,
  targetBars: number,
  maxPerRequest: number
): Promise<Candle[]> {
  const collected = new Map<number, Candle>();
  let endTime: number | undefined;
  const maxPages = Math.max(1, Math.ceil(targetBars / maxPerRequest));

  for (let page = 0; page < maxPages; page++) {
    const remaining = targetBars - collected.size;
    if (remaining <= 0) break;
    const reqLimit = Math.min(maxPerRequest, remaining);
    const batch = await restClient.getKlines(symbol, interval, reqLimit, undefined, endTime);
    if (!batch || batch.length === 0) break;

    let added = 0;
    let earliestOpenTime = Number.POSITIVE_INFINITY;
    for (const c of batch) {
      if (c.openTime < earliestOpenTime) earliestOpenTime = c.openTime;
      if (!collected.has(c.openTime)) {
        collected.set(c.openTime, c);
        added++;
      }
    }

    if (added === 0 || !Number.isFinite(earliestOpenTime) || batch.length < Math.min(reqLimit, 10)) {
      break;
    }
    endTime = earliestOpenTime - 1;
  }

  return Array.from(collected.values()).sort((a, b) => a.openTime - b.openTime);
}

/**
 * Fetches real historical Futures candles from the exchange REST API (Binance or MEXC)
 * with backward pagination so multi-day 1m/5m/15m histories can be retrieved cleanly.
 */
export async function fetchRealHistoricalKlines(
  restClient: HistoricalKlineClient,
  symbol: string,
  bars1m = 600
): Promise<{
  candles1m: Candle[];
  candles5m: Candle[];
  candles15m: Candle[];
}> {
  const safeTarget1m = Math.min(4500, Math.max(120, bars1m));
  const perReqMax = restClient.exchangeId === 'mexc' ? 1500 : 1500;
  const target5m = Math.min(1500, Math.ceil(safeTarget1m / 5) + 40);
  const target15m = Math.min(1000, Math.ceil(safeTarget1m / 15) + 40);

  const [candles1m, candles5m, candles15m] = await Promise.all([
    fetchPaginatedKlines(restClient, symbol, '1m', safeTarget1m, perReqMax),
    fetchPaginatedKlines(restClient, symbol, '5m', target5m, perReqMax),
    fetchPaginatedKlines(restClient, symbol, '15m', target15m, perReqMax),
  ]);

  logEvent('INFO', 'historical_data', 'Fetched real Futures historical klines', {
    exchangeId: restClient.exchangeId ?? 'binance',
    symbol,
    bars1m: candles1m.length,
    bars5m: candles5m.length,
    bars15m: candles15m.length,
  });

  return { candles1m, candles5m, candles15m };
}

export function getBinancePublicVisionDailyKlineUrl(
  symbol: string,
  interval: '1m' | '5m' | '15m' | '1h',
  utcDateStr: string // YYYY-MM-DD
): string {
  return `https://data.binance.vision/data/futures/um/daily/klines/${symbol}/${interval}/${symbol}-${interval}-${utcDateStr}.zip`;
}

/**
 * Pure Node.js single-entry ZIP CSV parser for Binance Public Data Vision archives.
 * Extracts standard PKZIP local file header (compression method 8 deflate or 0 stored)
 * and parses Binance Futures CSV rows into validated Candle objects.
 */
export function parseBinanceVisionZipCsv(zipBuffer: Buffer): Candle[] {
  // Local file header signature: 0x04034b50
  if (zipBuffer.length < 30 || zipBuffer.readUInt32LE(0) !== 0x04034b50) {
    throw new Error('Invalid ZIP header for Binance Public Data archive.');
  }

  const compressionMethod = zipBuffer.readUInt16LE(8);
  const compressedSize = zipBuffer.readUInt32LE(18);
  const fileNameLen = zipBuffer.readUInt16LE(26);
  const extraLen = zipBuffer.readUInt16LE(28);
  const dataStart = 30 + fileNameLen + extraLen;

  // Locate Central Directory signature (0x02014b50) if bit 3 data descriptor set compressedSize to 0
  let sliceEnd = compressedSize > 0 ? dataStart + compressedSize : zipBuffer.length;
  if (compressedSize === 0) {
    const cdOffset = zipBuffer.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), dataStart);
    if (cdOffset !== -1) {
      // Data descriptor (12 or 16 bytes) may precede central directory
      sliceEnd = cdOffset;
    }
  }

  const compressedData = zipBuffer.subarray(dataStart, sliceEnd);
  let csvText: string;

  if (compressionMethod === 0) {
    csvText = compressedData.toString('utf8');
  } else if (compressionMethod === 8) {
    csvText = zlib.inflateRawSync(compressedData).toString('utf8');
  } else {
    throw new Error(`Unsupported ZIP compression method: ${compressionMethod}`);
  }

  const lines = csvText.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const candles: Candle[] = [];

  for (const line of lines) {
    if (line.startsWith('open_time')) continue; // Skip header row
    const cols = line.split(',');
    if (cols.length < 11) continue;
    const openTime = Number(cols[0]);
    const open = Number(cols[1]);
    const high = Number(cols[2]);
    const low = Number(cols[3]);
    const close = Number(cols[4]);
    const volume = Number(cols[5]);
    const closeTime = Number(cols[6]);
    const quoteVolume = Number(cols[7]);
    const trades = Number(cols[8]);
    const takerBuyBaseVolume = Number(cols[9]);
    const takerBuyQuoteVolume = Number(cols[10]);

    if (!Number.isFinite(openTime) || !Number.isFinite(close) || close <= 0) continue;

    candles.push({
      openTime,
      closeTime,
      open,
      high,
      low,
      close,
      volume,
      quoteVolume,
      trades,
      takerBuyBaseVolume,
      takerBuyQuoteVolume,
      isClosed: true,
    });
  }

  return candles;
}

export async function downloadBinancePublicVisionKlines(
  symbol: string,
  interval: '1m' | '5m' | '15m' | '1h',
  utcDateStr: string
): Promise<Candle[]> {
  const url = getBinancePublicVisionDailyKlineUrl(symbol, interval, utcDateStr);
  const resp = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(15_000) });
  if (!resp.ok) {
    throw new Error(`Binance Public Data Vision returned HTTP ${resp.status} for ${url}`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  return parseBinanceVisionZipCsv(buf);
}
