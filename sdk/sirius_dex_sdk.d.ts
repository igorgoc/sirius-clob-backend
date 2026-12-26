import type { Account, SignedTransaction } from 'tsjs-xpx-chain-sdk';

export type SiriusNetworkName = 'testnet2' | 'mainnet';
export type SiriusPair = 'xpx_usdt' | 'xpx_bnb' | 'bnb_usdt';
export type OrderSide = 'buy' | 'sell' | 'BUY' | 'SELL';
export type OrderType = 'LIMIT' | 'MARKET' | 'POST_ONLY' | 'IOC';

export interface SiriusDexClientOptions {
  apiBase: string;
  network?: SiriusNetworkName;
  usdtMosaicId?: string;
  bnbMosaicId?: string;
  feeCollectorAddresses?: string[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface L1TxDescriptor {
  kind: 'EXCHANGE_OFFER' | 'ADD_EXCHANGE_OFFER' | 'REMOVE_EXCHANGE_OFFER' | 'TRANSFER_UI_FEE';
  entityType: number;
  version?: number;
  offers?: Array<{
    mosaicId: string;
    mosaicAmount?: string;
    cost?: string;
    type?: number;
    offerType?: number;
    ownerPublicKey?: string;
    duration?: string;
  }>;
  recipientAddress?: string;
  mosaicId?: string;
  amountAtomic?: string;
  message?: string;
}

export interface L1TxPlan {
  networkType: number;
  generationHash: string;
  bundleType: string;
  maxFeeAtomic: string;
  transactions: L1TxDescriptor[];
}

export interface TradeBounds {
  intent?: 'TRADE';
  pair: SiriusPair;
  side: 'BUY' | 'SELL';
  orderType?: OrderType;
  limitPrice: number;
  requestedBaseAtomic: string | number | bigint;
  allowReplace?: boolean;
  expectedDurationBlocks?: number | string | null;
}

export interface CancelBounds {
  intent: 'CANCEL';
  pair: 'xpx_usdt' | 'xpx_bnb';
  side?: 'BUY' | 'SELL';
}

export type SignBounds = TradeBounds | CancelBounds;

export interface MakeOrderParams {
  pair: 'xpx_usdt' | 'xpx_bnb';
  side: OrderSide;
  baseAmount: number | string;
  limitPrice: number | string;
  durationBlocks?: number;
  replaceExisting?: boolean;
  confirmFatFinger?: boolean;
  waitForConfirm?: boolean;
  directSiriusNodeUrl?: string | null;
}

export interface TakeOrderParams {
  pair: SiriusPair;
  side: OrderSide;
  baseAmount: number | string;
  orderType?: 'MARKET' | 'LIMIT' | 'IOC';
  limitPrice?: number | string;
  maxSlippagePct?: number;
  confirmFatFinger?: boolean;
  waitForConfirm?: boolean;
  directSiriusNodeUrl?: string | null;
}

export interface PlaceOrderParams {
  pair: SiriusPair;
  side: OrderSide;
  orderType?: OrderType;
  baseAmount: number | string;
  limitPrice?: number | string;
  maxSlippagePct?: number;
  durationBlocks?: number;
  replaceExisting?: boolean;
  confirmFatFinger?: boolean;
  waitForConfirm?: boolean;
  directSiriusNodeUrl?: string | null;
}

export interface ReplaceOrderParams {
  pair: 'xpx_usdt' | 'xpx_bnb';
  side: OrderSide;
  baseAmount: number | string;
  limitPrice: number | string;
  durationBlocks?: number;
  orderType?: 'POST_ONLY' | 'LIMIT';
  confirmFatFinger?: boolean;
  waitForConfirm?: boolean;
  directSiriusNodeUrl?: string | null;
}

export interface CancelOrderParams {
  pair: 'xpx_usdt' | 'xpx_bnb';
  side: OrderSide;
  waitForConfirm?: boolean;
  directSiriusNodeUrl?: string | null;
}

export interface OrderExecutionResult {
  quote?: any;
  plan?: any;
  signedTx: SignedTransaction;
  hash: string;
  broadcast: any;
  confirmation: any | null;
}

export declare const MAX_OFFER_DURATION_BLOCKS: bigint;
export declare const CLIENT_MAX_TX_FEE_ATOMIC: bigint;
export declare const CLIENT_MAX_UI_FEE_ATOMIC: bigint;

export declare function verifyTxPlanBounds(
  txPlan: L1TxPlan,
  bounds: SignBounds,
  netCfg: any,
  signerPublicKey?: string
): void;

export declare function signTxPlan(
  signer: Account,
  txPlan: L1TxPlan,
  bounds: SignBounds,
  netCfg?: any
): SignedTransaction;

export declare class SiriusDexClient {
  readonly apiBase: string;
  constructor(options: SiriusDexClientOptions);
  static accountFromPrivateKey(privateKeyHex: string, network?: SiriusNetworkName): Account;

  getHealth(): Promise<any>;
  getInfo(): Promise<any>;
  getMetrics(): Promise<any>;
  getDepth(pair?: SiriusPair): Promise<any>;
  getTicker(pair?: SiriusPair): Promise<any>;
  getTrades(pair?: SiriusPair, opts?: { limit?: number }): Promise<any>;
  getCandles(pair?: SiriusPair, opts?: { interval?: string; limit?: number }): Promise<any>;
  getOffers(account: string, pair?: SiriusPair | null): Promise<any>;
  getOnchainBalance(account: string): Promise<any>;
  getChainTiming(): Promise<any>;
  getTxStatus(hash: string, pair?: SiriusPair | null): Promise<any>;
  getVerifiedOracle(pair?: SiriusPair, opts?: { side?: OrderSide; limitPrice?: number }): Promise<any>;
  getBridgeInfo(): Promise<any>;
  waitForConfirmation(hash: string, opts?: { pair?: SiriusPair | null; timeoutMs?: number; pollIntervalMs?: number }): Promise<any>;

  quoteOrder(params: Record<string, any>): Promise<any>;
  buildReplacePlan(params: Record<string, any>): Promise<any>;
  buildCancelPlan(params: { account: string; pair?: SiriusPair; side: OrderSide }): Promise<any>;

  verifyPlan(txPlan: L1TxPlan, bounds: SignBounds, signerPublicKey?: string): void;
  signPlan(signer: Account, txPlan: L1TxPlan, bounds: SignBounds): SignedTransaction;
  announce(signedTx: SignedTransaction, pair?: SiriusPair): Promise<any>;
  announceDirectToSiriusNode(siriusNodeUrl: string, signedTx: SignedTransaction): Promise<any>;

  makeOrder(signer: Account, params: MakeOrderParams): Promise<OrderExecutionResult>;
  takeOrder(signer: Account, params: TakeOrderParams): Promise<OrderExecutionResult>;
  placeOrder(signer: Account, params: PlaceOrderParams): Promise<OrderExecutionResult>;
  replaceOrder(signer: Account, params: ReplaceOrderParams): Promise<OrderExecutionResult>;
  cancelOrder(signer: Account, params: CancelOrderParams): Promise<OrderExecutionResult>;
}
