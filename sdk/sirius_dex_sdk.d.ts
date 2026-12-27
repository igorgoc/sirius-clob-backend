import type { Account, SignedTransaction } from 'tsjs-xpx-chain-sdk';

export type SiriusNetworkName = 'testnet2' | 'mainnet';
export type SiriusPair = 'xpx_usdt' | 'xpx_bnb' | 'bnb_usdt';
export type OrderSide = 'buy' | 'sell' | 'BUY' | 'SELL';
export type OrderType = 'LIMIT' | 'MARKET' | 'POST_ONLY' | 'IOC';
export type DecimalInput = string | number;
export type AtomicInput = string | number | bigint;
export type SubmissionPhase = 'announce' | 'confirm';
export type SubmissionState = 'REJECTED' | 'UNKNOWN' | 'ACCEPTED_UNCONFIRMED';

export interface SiriusDexClientOptions {
  apiBase: string;
  network?: SiriusNetworkName;
  usdtMosaicId?: string;
  bnbMosaicId?: string;
  feeCollectorAddresses?: string[];
  siriusNodeUrls?: string[];
  allowInsecureLocalhost?: boolean;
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
  /** Exact positive decimal string (recommended) or finite positive number */
  limitPrice: DecimalInput;
  requestedBaseAtomic: AtomicInput;
  allowReplace?: boolean;
  expectedDurationBlocks?: number | string | bigint | null;
  /** Caller-approved explicit maximum UI fee in atomic XPX (defaults to 0n) */
  maxUiFeeAtomic?: AtomicInput;
  /** Opt-in: permit up to 1 whole XPX rounding on UI fees for >= 5 XPX swept (still capped by maxUiFeeAtomic) */
  allowWholeXpxUiFeeRounding?: boolean;
  /** Opt-in: permit at most 1 atomic unit (10^-6) Catapult quantization slack on price check (default false = strict) */
  allowOneAtomicUnitRounding?: boolean;
  /** Optional hard maximum total signed quote exposure in atomic units (BUY: swept + resting) */
  maxTotalQuoteSpendAtomic?: AtomicInput | null;
  /** Optional hard minimum total signed quote exposure in atomic units (SELL: immediate swept + resting potential proceeds) */
  minTotalQuoteReceiveAtomic?: AtomicInput | null;
}

export interface CancelBounds {
  intent: 'CANCEL';
  pair: 'xpx_usdt' | 'xpx_bnb';
  side?: 'BUY' | 'SELL';
}

export type SignBounds = TradeBounds | CancelBounds;

export interface VerifiedPlanEconomics {
  intent: 'TRADE' | 'CANCEL';
  signedBaseAtomic: bigint;
  /** Total signed quote exposure (`sweepQuoteAtomic + addQuoteAtomic`) */
  signedQuoteAtomic: bigint;
  sweepBaseAtomic: bigint;
  addBaseAtomic: bigint;
  /** Immediate execution swept quote amount */
  sweepQuoteAtomic: bigint;
  /** Resting offer quote exposure (potential proceeds/spend until filled) */
  addQuoteAtomic: bigint;
  maxFeeAtomic: bigint;
  uiFeeAtomic: bigint;
}

export interface OnSignedPayload {
  hash: string;
  signedTx: SignedTransaction;
  pair: SiriusPair;
  intent: 'TRADE' | 'CANCEL';
  economics: VerifiedPlanEconomics;
}

export type OnSignedCallback = (payload: OnSignedPayload) => void | Promise<void>;

export interface ConfirmationOptions {
  pair?: SiriusPair | null;
  siriusNodeUrls?: string[] | null;
  /** Strict positive safe integer (Mainnet >= 2, Testnet 2 >= 1, max 100000) */
  minConfirmations?: number | string | bigint | null;
  expectedSignerPublicKey?: string | null;
  allowUnverifiedApiStatus?: boolean;
  timeoutMs?: number;
  pollIntervalMs?: number;
}

export interface IndependentConfirmationResult {
  status: 'CONFIRMED' | 'UNKNOWN';
  verifiedOnChain: boolean;
  trustModel: 'independent_sirius_nodes';
  hash: string;
  height?: number;
  heightStr?: string;
  signer?: string;
  confirmations: number;
  confirmationsStr: string;
  requiredConfirmations: number;
  agreeingNodes: number;
  requiredNodes: number;
  reason?: string;
}

export interface ApiReportedStatusResult {
  status: 'API_REPORTED_CONFIRMED' | 'API_REPORTED_FAILED' | 'API_REPORTED_PENDING' | 'UNKNOWN';
  trustModel: 'api_reported';
  verifiedOnChain: false;
  requestedHash: string;
  reportedHash: string | null;
  hashMatched: boolean;
  height: number | null;
  reason: string | null;
  rawResponse: any;
}

export interface BroadcastAcceptanceResult {
  ok: boolean;
  accepted: true;
  finalized: false;
  hash: string;
  node?: string;
  [key: string]: any;
}

export interface PreparedTransactionResult {
  quote?: any;
  plan?: any;
  signedTx: SignedTransaction;
  hash: string;
  economics: VerifiedPlanEconomics;
  bounds: SignBounds;
  pair: SiriusPair;
}

export interface SubmitSignedOptions {
  pair?: SiriusPair;
  directSiriusNodeUrl?: string | null;
  waitForConfirm?: boolean;
  confirmOptions?: ConfirmationOptions | null;
  expectedSignerPublicKey?: string | null;
  economics?: VerifiedPlanEconomics | null;
}

export interface MakeOrderParams {
  pair: 'xpx_usdt' | 'xpx_bnb';
  side: OrderSide;
  baseAmount: DecimalInput;
  limitPrice: DecimalInput;
  durationBlocks?: number | string | bigint;
  replaceExisting?: boolean;
  allowOneAtomicUnitRounding?: boolean;
  maxTotalQuoteSpendAtomic?: AtomicInput | null;
  minTotalQuoteReceiveAtomic?: AtomicInput | null;
  confirmFatFinger?: boolean;
  onSigned?: OnSignedCallback | null;
  waitForConfirm?: boolean;
  confirmOptions?: ConfirmationOptions | null;
  directSiriusNodeUrl?: string | null;
}

export interface TakeOrderParams {
  pair: SiriusPair;
  side: OrderSide;
  baseAmount: DecimalInput;
  orderType?: 'MARKET' | 'LIMIT' | 'IOC';
  /** Required independent caller worst-case price bound (max BUY / min SELL), even on MARKET orders */
  limitPrice: DecimalInput;
  maxSlippagePct?: number;
  maxUiFeeAtomic?: AtomicInput;
  allowWholeXpxUiFeeRounding?: boolean;
  allowOneAtomicUnitRounding?: boolean;
  maxTotalQuoteSpendAtomic?: AtomicInput | null;
  minTotalQuoteReceiveAtomic?: AtomicInput | null;
  confirmFatFinger?: boolean;
  onSigned?: OnSignedCallback | null;
  waitForConfirm?: boolean;
  confirmOptions?: ConfirmationOptions | null;
  directSiriusNodeUrl?: string | null;
}

export interface PlaceOrderParams {
  pair: SiriusPair;
  side: OrderSide;
  orderType?: OrderType;
  baseAmount: DecimalInput;
  /** Required independent caller worst-case price bound (max BUY / min SELL) */
  limitPrice: DecimalInput;
  maxSlippagePct?: number;
  durationBlocks?: number | string | bigint;
  replaceExisting?: boolean;
  maxUiFeeAtomic?: AtomicInput;
  allowWholeXpxUiFeeRounding?: boolean;
  allowOneAtomicUnitRounding?: boolean;
  maxTotalQuoteSpendAtomic?: AtomicInput | null;
  minTotalQuoteReceiveAtomic?: AtomicInput | null;
  confirmFatFinger?: boolean;
  onSigned?: OnSignedCallback | null;
  waitForConfirm?: boolean;
  confirmOptions?: ConfirmationOptions | null;
  directSiriusNodeUrl?: string | null;
}

export interface ReplaceOrderParams {
  pair: 'xpx_usdt' | 'xpx_bnb';
  side: OrderSide;
  baseAmount: DecimalInput;
  limitPrice: DecimalInput;
  durationBlocks?: number | string | bigint;
  orderType?: 'POST_ONLY' | 'LIMIT';
  allowOneAtomicUnitRounding?: boolean;
  maxTotalQuoteSpendAtomic?: AtomicInput | null;
  minTotalQuoteReceiveAtomic?: AtomicInput | null;
  confirmFatFinger?: boolean;
  onSigned?: OnSignedCallback | null;
  waitForConfirm?: boolean;
  confirmOptions?: ConfirmationOptions | null;
  directSiriusNodeUrl?: string | null;
}

export interface CancelOrderParams {
  pair: 'xpx_usdt' | 'xpx_bnb';
  side: OrderSide;
  onSigned?: OnSignedCallback | null;
  waitForConfirm?: boolean;
  confirmOptions?: ConfirmationOptions | null;
  directSiriusNodeUrl?: string | null;
}

export interface OrderExecutionResult {
  quote?: any;
  plan?: any;
  signedTx: SignedTransaction;
  hash: string;
  economics: VerifiedPlanEconomics;
  broadcast: BroadcastAcceptanceResult;
  confirmation: IndependentConfirmationResult | ApiReportedStatusResult | null;
}

export declare class SiriusSubmissionError extends Error {
  readonly phase: SubmissionPhase;
  readonly submissionState: SubmissionState;
  readonly hash: string;
  readonly signedTx: SignedTransaction;
  readonly economics: VerifiedPlanEconomics | null;
  readonly broadcast: BroadcastAcceptanceResult | null;
  readonly cause: unknown;
  readonly status: number | string | null;
  readonly code: string | null;
}

export declare const MAX_OFFER_DURATION_BLOCKS: bigint;
export declare const MAX_CONFIRMATIONS_DEPTH: bigint;
export declare const MAINNET_MIN_CONFIRMATIONS: bigint;
export declare const TESTNET_MIN_CONFIRMATIONS: bigint;
export declare const CLIENT_MAX_TX_FEE_ATOMIC: bigint;
export declare const CLIENT_MAX_UI_FEE_ATOMIC: bigint;
export declare const MIN_UI_FEE_SWEEP_XPX_ATOMIC: bigint;

export declare function parsePositiveDecimalToRational(
  value: DecimalInput,
  label?: string
): { num: bigint; den: bigint; raw: string };

export declare function parseMinConfirmationsStrict(
  raw: number | string | bigint | null | undefined,
  networkName?: SiriusNetworkName
): bigint;

export declare function parseStrictBoolean(
  raw: boolean | undefined,
  defaultValue: boolean,
  label: string
): boolean;

export declare function classifyBroadcastFailure(err: unknown): 'REJECTED' | 'UNKNOWN';

export declare function toAtomicFloor(amount: DecimalInput, decimals?: number): bigint;

export declare function verifyTxPlanBounds(
  txPlan: L1TxPlan,
  bounds: SignBounds,
  netCfg: any,
  signerPublicKey?: string
): VerifiedPlanEconomics;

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
  getOnchainBalance(addressOrPublicKey: string): Promise<any>;
  getChainTiming(): Promise<any>;
  getTxStatus(hash: string, pair?: SiriusPair | null): Promise<ApiReportedStatusResult>;
  getVerifiedOracle(pair?: SiriusPair, opts?: { side?: OrderSide; limitPrice?: DecimalInput }): Promise<any>;
  getBridgeInfo(): Promise<any>;

  verifyConfirmationOnSiriusNodes(
    hash: string,
    opts?: {
      siriusNodeUrls?: string[] | null;
      minConfirmations?: number | string | bigint | null;
      expectedSignerPublicKey?: string | null;
    }
  ): Promise<IndependentConfirmationResult>;

  waitForApiReportedStatus(
    hash: string,
    opts?: { pair?: SiriusPair | null; timeoutMs?: number; pollIntervalMs?: number }
  ): Promise<ApiReportedStatusResult>;

  waitForConfirmation(
    hash: string,
    opts?: ConfirmationOptions
  ): Promise<IndependentConfirmationResult | ApiReportedStatusResult>;

  quoteOrder(params: Record<string, any>): Promise<any>;
  buildReplacePlan(params: Record<string, any>): Promise<any>;
  buildCancelPlan(params: { account: string; pair?: SiriusPair; side: OrderSide }): Promise<any>;

  verifyPlan(txPlan: L1TxPlan, bounds: SignBounds, signerPublicKey?: string): VerifiedPlanEconomics;
  signPlan(signer: Account, txPlan: L1TxPlan, bounds: SignBounds): SignedTransaction;
  announce(signedTx: SignedTransaction, pair?: SiriusPair): Promise<BroadcastAcceptanceResult>;
  announceDirectToSiriusNode(siriusNodeUrl: string, signedTx: SignedTransaction): Promise<BroadcastAcceptanceResult>;
  submitSigned(signedTx: SignedTransaction, opts?: SubmitSignedOptions): Promise<OrderExecutionResult>;

  prepareOrder(signer: Account, params: Omit<PlaceOrderParams, 'onSigned' | 'waitForConfirm' | 'confirmOptions' | 'directSiriusNodeUrl'>): Promise<PreparedTransactionResult>;
  prepareReplace(signer: Account, params: Omit<ReplaceOrderParams, 'onSigned' | 'waitForConfirm' | 'confirmOptions' | 'directSiriusNodeUrl'>): Promise<PreparedTransactionResult>;
  prepareCancel(signer: Account, params: { pair?: 'xpx_usdt' | 'xpx_bnb'; side: OrderSide }): Promise<PreparedTransactionResult>;

  makeOrder(signer: Account, params: MakeOrderParams): Promise<OrderExecutionResult>;
  takeOrder(signer: Account, params: TakeOrderParams): Promise<OrderExecutionResult>;
  placeOrder(signer: Account, params: PlaceOrderParams): Promise<OrderExecutionResult>;
  replaceOrder(signer: Account, params: ReplaceOrderParams): Promise<OrderExecutionResult>;
  cancelOrder(signer: Account, params: CancelOrderParams): Promise<OrderExecutionResult>;
}
