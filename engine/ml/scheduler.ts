import type { ExchangeId } from '../types';
import { logEvent } from '../utils/logger';

/**
 * Coordinates scheduled Walk-Forward ML training across independent exchange engines
 * so Binance and MEXC never run CPU/memory-heavy training simultaneously on Railway.
 */
export class SerializedTrainingCoordinator {
  private activeExchange: ExchangeId | null = null;
  private queue: Promise<void> = Promise.resolve();

  public getActiveExchange(): ExchangeId | null {
    return this.activeExchange;
  }

  public isBusy(): boolean {
    return this.activeExchange !== null;
  }

  public async runExclusive<T>(exchangeId: ExchangeId, task: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.queue;
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });

    await prev;
    this.activeExchange = exchangeId;
    logEvent('INFO', 'ml_scheduler', `Acquired serialized ML training lock for ${exchangeId}`);

    try {
      return await task();
    } finally {
      this.activeExchange = null;
      release();
      logEvent('INFO', 'ml_scheduler', `Released ML training lock for ${exchangeId}`);
    }
  }
}
