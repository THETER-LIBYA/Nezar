import type {
  AccountSnapshot,
  Candle,
  ContractSpec,
  ExchangeCapabilities,
  ExchangeId,
  LeverageBracket,
  OpenPositionState,
  OrderBookLevel,
  Timeframe,
} from '../types';
import type { RateLimitState } from '../binance/rest-client';

export interface ExchangeVerifyResult {
  valid: boolean;
  canTrade: boolean;
  canWithdraw: boolean;
  ipRestricted?: boolean;
  serverEgressIp?: string | null;
  feeTier: number;
  totalWalletBalance: number;
  availableBalance: number;
  failedPermission?: string;
  permissions?: Record<string, boolean>;
  capabilities?: ExchangeCapabilities;
  error?: string;
}

export interface ExchangePlaceOrderParams {
  symbol: string;
  side: 'BUY' | 'SELL';
  type: 'MARKET' | 'LIMIT' | 'STOP_MARKET' | 'TAKE_PROFIT_MARKET';
  quantity?: string;
  price?: string;
  stopPrice?: string;
  timeInForce?: 'GTC' | 'IOC' | 'FOK' | 'GTX';
  reduceOnly?: boolean;
  closePosition?: boolean;
  workingType?: 'MARK_PRICE' | 'CONTRACT_PRICE';
  newClientOrderId: string;
  marginType?: 'ISOLATED' | 'CROSSED';
  leverage?: number;
  direction?: 'LONG' | 'SHORT';
  positionSide?: 'BOTH' | 'LONG' | 'SHORT';
  contractSize?: number;
}

export interface ExchangePlacedOrderResult {
  orderId: number;
  clientOrderId: string;
  symbol: string;
  status: string;
  origQty: string;
  executedQty: string;
  avgPrice: string;
}

export interface ExchangeOpenOrder {
  orderId: number;
  clientOrderId: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  type: string;
  origQty: number;
  executedQty: number;
  price: number;
  stopPrice: number;
  reduceOnly: boolean;
  status: string;
  time: number;
}

export interface ExchangeUserTrade {
  id: number;
  orderId: number;
  symbol: string;
  side: 'BUY' | 'SELL';
  price: number;
  qty: number;
  quoteQty: number;
  commission: number;
  commissionAsset: string;
  realizedPnl: number;
  maker: boolean;
  time: number;
}

export interface ExchangeIncomeRecord {
  symbol: string;
  incomeType: string;
  income: number;
  asset: string;
  time: number;
  tranId: number;
}

export interface ExchangeRestClient {
  readonly exchangeId: ExchangeId;
  hasCredentials(): boolean;
  updateCredentials(apiKey: string, apiSecret: string): void;
  getRateLimitState(): RateLimitState;
  getTimeOffsetMs(): number;
  syncServerTime(): Promise<number>;
  getExchangeInfo(): Promise<Map<string, ContractSpec>>;
  getDepth(
    symbol: string,
    limit?: 5 | 10 | 20 | 50 | 100 | 500 | 1000
  ): Promise<{ lastUpdateId: number; bids: OrderBookLevel[]; asks: OrderBookLevel[] }>;
  getKlines(
    symbol: string,
    interval: Timeframe,
    limit?: number,
    startTime?: number,
    endTime?: number
  ): Promise<Candle[]>;
  getTicker24hr(): Promise<
    Array<{
      symbol: string;
      priceChangePercent: number;
      lastPrice: number;
      volume: number;
      quoteVolume: number;
    }>
  >;
  getPremiumIndex(): Promise<
    Array<{
      symbol: string;
      markPrice: number;
      indexPrice: number;
      lastFundingRate: number;
      nextFundingTime: number;
    }>
  >;
  getOpenInterestHist?(
    symbol: string,
    period?: '5m' | '15m' | '1h',
    limit?: number
  ): Promise<Array<{ timestamp: number; sumOpenInterest: number; sumOpenInterestValue: number }>>;
  verifyCredentialsAndPermissions(): Promise<ExchangeVerifyResult>;
  getCapabilities?(): ExchangeCapabilities | null;
  probeCapabilities?(): Promise<ExchangeCapabilities>;
  getAccountSnapshot(): Promise<AccountSnapshot>;
  getPositionRisk(symbol?: string): Promise<OpenPositionState[]>;
  getLeverageBrackets?(symbol?: string): Promise<Map<string, LeverageBracket[]>>;
  getCommissionRate?(symbol: string): Promise<{ maker: number; taker: number }>;
  getIncomeHistory(
    incomeType?: 'REALIZED_PNL' | 'COMMISSION' | 'FUNDING_FEE',
    startTime?: number,
    limit?: number
  ): Promise<ExchangeIncomeRecord[]>;
  getOpenOrders(symbol?: string): Promise<ExchangeOpenOrder[]>;
  getUserTrades(symbol: string, limit?: number, startTime?: number): Promise<ExchangeUserTrade[]>;
  setMarginType(symbol: string, marginType: 'ISOLATED' | 'CROSSED'): Promise<void>;
  setLeverage(
    symbol: string,
    leverage: number,
    symbolSpec?: ContractSpec,
    direction?: 'LONG' | 'SHORT',
    marginType?: 'ISOLATED' | 'CROSSED'
  ): Promise<{ leverage: number; maxNotionalValue: string }>;
  placeOrder(params: ExchangePlaceOrderParams): Promise<ExchangePlacedOrderResult>;
  queryOrderByClientId(symbol: string, origClientOrderId: string): Promise<ExchangePlacedOrderResult>;
  cancelOrder(symbol: string, origClientOrderId: string): Promise<void>;
  cancelAllOpenOrders(symbol: string): Promise<void>;
}

export interface ExchangeWsManager {
  readonly exchangeId: ExchangeId;
  isMarketConnected(): boolean;
  isUserConnected(): boolean;
  getLastMarketMessageAt(): number;
  getSubscribedCount(): number;
  startWatchdog(): void;
  setMarketSubscriptions(symbols: string[]): Promise<void>;
  connectMarketStream(): void;
  connectUserDataStream(): Promise<void>;
  shutdown(): Promise<void>;
}
