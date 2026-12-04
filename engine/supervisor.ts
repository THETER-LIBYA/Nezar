import http from 'node:http';
import crypto from 'node:crypto';
import { normalizeEngineSecret } from '@/lib/server/engine-auth';
import { NizarQuantEngine } from './index';
import { SerializedTrainingCoordinator } from './ml/scheduler';
import type { ExchangeId } from './types';
import { flushLogsNow, logEvent } from './utils/logger';

export class MultiExchangeEngineSupervisor {
  public readonly trainingCoordinator = new SerializedTrainingCoordinator();
  public readonly binanceEngine: NizarQuantEngine;
  public readonly mexcEngine: NizarQuantEngine;

  private httpServer: http.Server | null = null;
  private memoryWatchdogTimer: ReturnType<typeof setInterval> | null = null;

  constructor() {
    this.binanceEngine = new NizarQuantEngine({
      exchangeId: 'binance',
      trainingCoordinator: this.trainingCoordinator,
      startHttpServer: false,
    });
    this.mexcEngine = new NizarQuantEngine({
      exchangeId: 'mexc',
      trainingCoordinator: this.trainingCoordinator,
      startHttpServer: false,
    });
  }

  public getEngine(exchangeId: ExchangeId): NizarQuantEngine {
    return exchangeId === 'mexc' ? this.mexcEngine : this.binanceEngine;
  }

  public getExchangesSummary() {
    return {
      binance: this.binanceEngine.getCompactSummary(),
      mexc: this.mexcEngine.getCompactSummary(),
      trainingActiveExchange: this.trainingCoordinator.getActiveExchange(),
    };
  }

  public async start(portOverride?: number): Promise<void> {
    logEvent('INFO', 'supervisor', 'Starting Multi-Exchange Engine Supervisor (Binance + MEXC)');
    this.startHttpServer(portOverride);

    this.memoryWatchdogTimer = setInterval(() => {
      const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));
      if (rssMb > 420) {
        logEvent('WARN', 'supervisor', 'High engine memory usage detected', { rssMb });
      }
    }, 60_000);

    const results = await Promise.allSettled([
      this.binanceEngine.start(),
      this.mexcEngine.start(),
    ]);

    for (const [idx, res] of results.entries()) {
      const ex: ExchangeId = idx === 0 ? 'binance' : 'mexc';
      if (res.status === 'rejected') {
        logEvent('ERROR', 'supervisor', `Engine startup failed independently for ${ex}`, {
          exchangeId: ex,
          error: res.reason instanceof Error ? res.reason.message : String(res.reason),
        });
      }
    }
  }

  private isAuthorizedBearer(authHeader: string | undefined, expectedKey: string): boolean {
    if (!expectedKey || !authHeader) return false;
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (!match) return false;
    const provided = match[1].trim();
    if (!provided) return false;
    const providedDigest = crypto.createHash('sha256').update(provided).digest();
    const expectedDigest = crypto.createHash('sha256').update(expectedKey).digest();
    return crypto.timingSafeEqual(providedDigest, expectedDigest);
  }

  public startHttpServer(portOverride?: number): http.Server {
    if (this.httpServer) return this.httpServer;

    const port = portOverride ?? Number(process.env.ENGINE_PORT || process.env.PORT || 4000);

    this.httpServer = http.createServer(async (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');

      const method = (req.method ?? 'GET').toUpperCase();
      const rawUrl = req.url ?? '/';
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl, 'http://127.0.0.1');
      } catch {
        parsedUrl = new URL('http://127.0.0.1/');
      }
      const pathname = parsedUrl.pathname;
      const normalizedPath = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;

      // Exempt ONLY GET /health from ENGINE_API_KEY auth for Railway healthcheck
      if (method === 'GET' && normalizedPath === '/health') {
        const binHealth = this.binanceEngine.getHealthSummary();
        const mexHealth = this.mexcEngine.getHealthSummary();
        const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            ok: true,
            status: 'ok',
            state: binHealth.state,
            isReadyToTrade: binHealth.isReadyToTrade || mexHealth.isReadyToTrade,
            exchanges: {
              binance: binHealth,
              mexc: mexHealth,
            },
            memoryRssMb: rssMb,
            timestamp: new Date().toISOString(),
          })
        );
        return;
      }

      const engineKey = normalizeEngineSecret(process.env.ENGINE_API_KEY);
      const requireAuth = Boolean(engineKey) || process.env.NODE_ENV === 'production';
      if (requireAuth && !this.isAuthorizedBearer(req.headers.authorization, engineKey)) {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }

      if (normalizedPath === '/state' && method === 'GET') {
        const exchangeParam = parsedUrl.searchParams.get('exchange');
        const exchangesSummary = this.getExchangesSummary();

        if (exchangeParam === 'all') {
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              exchanges: {
                binance: this.binanceEngine.buildStatePayload(),
                mexc: this.mexcEngine.buildStatePayload(),
              },
              exchangesSummary,
            })
          );
          return;
        }

        const targetId: ExchangeId = exchangeParam === 'mexc' ? 'mexc' : 'binance';
        const payload = this.getEngine(targetId).buildStatePayload();
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            ...payload,
            exchangesSummary,
          })
        );
        return;
      }

      if (normalizedPath === '/control' && method === 'POST') {
        let body = '';
        let tooLarge = false;
        req.on('data', (chunk: Buffer | string) => {
          if (tooLarge) return;
          body += chunk.toString();
          if (Buffer.byteLength(body, 'utf8') > 64 * 1024) {
            tooLarge = true;
            res.statusCode = 413;
            res.end(JSON.stringify({ error: 'Payload too large' }));
            req.destroy();
          }
        });
        req.on('end', async () => {
          if (tooLarge) return;
          try {
            const parsed = JSON.parse(body || '{}') as { exchange?: string; action?: string; symbol?: string };
            const targetId: ExchangeId = parsed.exchange === 'mexc' ? 'mexc' : 'binance';
            const result = await this.getEngine(targetId).handleControlAction(parsed.action, { symbol: parsed.symbol });
            res.statusCode = result.status;
            res.end(
              JSON.stringify({
                ...result.body,
                exchangesSummary: this.getExchangesSummary(),
              })
            );
          } catch (err) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Invalid request' }));
          }
        });
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'Not found' }));
    });

    this.httpServer.listen(port, '0.0.0.0', () => {
      const addr = this.httpServer?.address();
      const listeningPort = typeof addr === 'object' && addr ? addr.port : port;
      logEvent('INFO', 'supervisor', `Multi-Exchange HTTP Supervisor listening on port ${listeningPort}`);
    });
    return this.httpServer;
  }

  public async shutdown(): Promise<void> {
    logEvent('INFO', 'supervisor', 'Graceful shutdown of multi-exchange engines initiated');
    if (this.memoryWatchdogTimer) {
      clearInterval(this.memoryWatchdogTimer);
      this.memoryWatchdogTimer = null;
    }

    await Promise.allSettled([
      this.binanceEngine.shutdown(),
      this.mexcEngine.shutdown(),
    ]);

    await flushLogsNow();
    if (this.httpServer) {
      await new Promise<void>((resolve) => {
        this.httpServer?.close(() => resolve());
      });
      this.httpServer = null;
    }
  }
}
