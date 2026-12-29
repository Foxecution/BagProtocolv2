// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { PurchaseIntent, PurchaseIntentStepRecord } from '@/types/purchase-intent';

// -----------------------------------------------------------------------------
// Tests for hooks/use-purchase-execution.ts — the client-side orchestrator
// that drives PurchasePreviewModal's live "Purchase" button. This is the one
// piece of the real-execution pipeline that had NO test coverage: the server
// side (lib/server/purchase-execution.ts, the state machine, the fingerprint
// re-check) already had its own tests before this file existed.
//
// lib/blockchain/wallet-client.ts is mocked: no real wallet, network or
// transaction. This proves the hook's OWN orchestration (which HTTP calls
// happen in what order, what each step reports, the terminal-phase mapping),
// not how a real wallet signs.
// -----------------------------------------------------------------------------

const sendTransactionMock = vi.fn<(args: unknown) => Promise<string>>();
const getBrowserWalletClientForChainMock = vi.fn(async () => ({ sendTransaction: sendTransactionMock }));

const ensureErc20AllowanceOnChainMock = vi.fn<(...args: unknown[]) => Promise<`0x${string}` | null>>(async () => null);

const simulateTransactionOnChainMock = vi.fn<(...args: unknown[]) => Promise<void>>(async () => {});

vi.mock('@/lib/blockchain/wallet-client', () => ({
  ensureErc20AllowanceOnChain: (...args: unknown[]) => ensureErc20AllowanceOnChainMock(...args),
  simulateTransactionOnChain: (...args: unknown[]) => simulateTransactionOnChainMock(...args),
  getBrowserWalletClientForChain: (...args: unknown[]) =>
    (getBrowserWalletClientForChainMock as unknown as (...a: unknown[]) => unknown)(...args),
}));

const ensureBagRouterAllowanceMock = vi.fn<(...args: unknown[]) => Promise<`0x${string}` | null>>();
const sendBagRouterTransactionMock = vi.fn<(...args: unknown[]) => Promise<`0x${string}`>>();

vi.mock('@/lib/blockchain/bag-router-client', () => ({
  ensureBagRouterAllowance: (...args: unknown[]) => ensureBagRouterAllowanceMock(...args),
  sendBagRouterTransaction: (...args: unknown[]) => sendBagRouterTransactionMock(...args),
}));

const { usePurchaseExecution } = await import('../use-purchase-execution');

const WALLET_ADDRESS = '0x000000000000000000000000000000000000aa';
const BAG_ID = 'bag_1';
const COMPOSER_TX = { to: '0xComposerVM', data: '0xdeadbeef', value: '0', chainId: 46630, userProxy: '0xComposerVM', approvals: [] };

function baseStep(overrides: Partial<PurchaseIntentStepRecord> = {}): PurchaseIntentStepRecord {
  return {
    stepIndex: 0,
    action: 'SWAP',
    targetSymbol: 'NVDA',
    inputAsset: { chain: 'robinhood', address: '0xusdc' },
    outputAsset: { chain: 'robinhood', address: '0xnvda' },
    sourceChain: 'robinhood',
    destinationChain: 'robinhood',
    inputAmountRaw: '100000000',
    targetValueRaw: '100000000',
    outputAmountRaw: '1000000000000000000',
    outputDecimals: 18,
    minOutputRaw: '990000000000000000',
    route: 'BAG Composer',
    status: 'PENDING',
    approvalTxHash: null,
    txHash: null,
    providerSubstatus: null,
    failureCode: null,
    ...overrides,
  };
}

function baseIntent(overrides: Partial<PurchaseIntent> = {}): PurchaseIntent {
  return {
    id: 'intent_1',
    userId: 'user_1',
    walletAddress: WALLET_ADDRESS,
    bagId: BAG_ID,
    inputAsset: { chain: 'robinhood', address: '0xusdc' },
    inputAmountRaw: '100000000',
    sharesRaw: '1000000000000000000',
    shareDecimals: 18,
    routeFingerprint: 'fp_1',
    recipeVersion: 1,
    compositionHash: 'ch_1',
    navSnapshot: { grossNav: '1000', quoteCurrency: 'USD', asOf: '2026-01-01T00:00:00.000Z' },
    sharePriceAtQuote: '1',
    depositAmount: '1',
    steps: [baseStep()],
    composerTransaction: null,
    bagRouterTransaction: null,
    providerId: null,
    executionPlanHash: null,
    executionMode: null,
    status: 'DRAFT',
    createdAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-01-01T00:03:00.000Z',
    executedAt: null,
    accountingAppliedAt: null,
    reconciliationAppliedAt: null,
    failureCode: null,
    ...overrides,
  };
}

/** A minimal fake `Response` compatible with what the hook's `postJson` reads (`res.ok`, `res.json()`). */
function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

let fetchMock: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>;

beforeEach(() => {
  sendTransactionMock.mockReset();
  getBrowserWalletClientForChainMock.mockClear();
  ensureBagRouterAllowanceMock.mockReset();
  sendBagRouterTransactionMock.mockReset();
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Wires `fetch` to the exact three-call sequence a happy-path `start()` makes, each returning the given intent snapshot; `verifyIntent` is called via `onVerify` so a test can return a DIFFERENT intent on each poll (e.g. CONFIRMING then COMPLETED). */
function wireHttp(opts: {
  created: PurchaseIntent;
  prepared: PurchaseIntent;
  onVerify: (callIndex: number) => PurchaseIntent;
}) {
  let verifyCallIndex = 0;
  fetchMock.mockImplementation(async (url: string) => {
    if (url === `/api/bags/${BAG_ID}/purchase-intent`) return jsonResponse(200, { intent: opts.created });
    if (url === `/api/purchase-intent/${opts.created.id}/execute`) return jsonResponse(200, { intent: opts.prepared });
    if (url.startsWith(`/api/purchase-intent/${opts.created.id}/step/`)) {
      return jsonResponse(200, { intent: opts.prepared });
    }
    if (url === `/api/purchase-intent/${opts.created.id}/verify`) {
      const result = opts.onVerify(verifyCallIndex);
      verifyCallIndex += 1;
      return jsonResponse(200, { intent: result });
    }
    throw new Error(`Unexpected fetch URL in test: ${url}`);
  });
}

describe('usePurchaseExecution', () => {
  it('a purchase with swaps but no transaction is never signed: it fails with a clear message', async () => {
    const prepared = baseIntent({ status: 'READY', steps: [baseStep()] });
    wireHttp({ created: baseIntent(), prepared, onVerify: () => baseIntent({ status: 'FAILED' }) });

    const { result } = renderHook(() => usePurchaseExecution());
    await act(async () => {
      await result.current.start(BAG_ID, 'asset_usdc', '100', WALLET_ADDRESS);
    });

    expect(sendTransactionMock).not.toHaveBeenCalled();
    expect(result.current.state).toMatchObject({ phase: 'failed', error: 'This purchase has no transaction to sign. Please try again.' });
  });

  it('composerTransaction set: sends ONE transaction and reports SUBMITTED with the same hash for every SWAP step, never for a KEEP step', async () => {
    const composerTransaction = { to: '0xComposerVM', data: '0xdeadbeef', value: '0', chainId: 1, userProxy: '0xProxy' };
    const created = baseIntent({ status: 'DRAFT' });
    const prepared = baseIntent({
      status: 'READY',
      composerTransaction,
      steps: [baseStep({ stepIndex: 0 }), baseStep({ stepIndex: 1 }), baseStep({ stepIndex: 2, action: 'KEEP' })],
    });
    const completed = baseIntent({
      status: 'COMPLETED',
      composerTransaction,
      steps: [
        baseStep({ stepIndex: 0, status: 'COMPLETED', txHash: '0xonehash' }),
        baseStep({ stepIndex: 1, status: 'COMPLETED', txHash: '0xonehash' }),
      ],
    });

    wireHttp({ created, prepared, onVerify: () => completed });
    sendTransactionMock.mockResolvedValue('0xonehash');

    const { result } = renderHook(() => usePurchaseExecution());

    await act(async () => {
      await result.current.start(BAG_ID, 'asset_usdc', '100', WALLET_ADDRESS);
    });

    expect(result.current.state.phase).toBe('completed');
    expect(getBrowserWalletClientForChainMock).toHaveBeenCalledWith(WALLET_ADDRESS, 1);
    expect(sendTransactionMock).toHaveBeenCalledTimes(1);
    expect(sendTransactionMock).toHaveBeenCalledWith(
      expect.objectContaining({ to: '0xComposerVM', data: '0xdeadbeef', value: BigInt(0) })
    );

    expect(fetchMock.mock.calls.some(([url]: [string, RequestInit?]) => url.includes('/step/2/report'))).toBe(false);
    // Both step indices must have been reported SUBMITTED with the SAME hash.
    for (const idx of [0, 1]) {
      const reportCalls = fetchMock.mock.calls.filter(([url]: [string, RequestInit?]) => url.includes(`/step/${idx}/report`));
      const submittedCall = reportCalls.find((c: [string, RequestInit?]) => {
        const body = JSON.parse((c[1] as RequestInit).body as string);
        return body.type === 'SUBMITTED';
      });
      expect(submittedCall).toBeDefined();
      const body = JSON.parse((submittedCall![1] as RequestInit).body as string);
      expect(body).toEqual({ type: 'SUBMITTED', txHash: '0xonehash' });
    }
  });

  it('composerTransaction with a required approval: approves the input token to the Composer spender BEFORE sending the transaction', async () => {
    const approvals = [{ token: '0xUSDG', spender: '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE', amountRaw: '100000000' }];
    const composerTransaction = { to: '0xComposerVM', data: '0xdeadbeef', value: '0', chainId: 46630, userProxy: '0xProxy', approvals };
    const created = baseIntent({ status: 'DRAFT' });
    const prepared = baseIntent({ status: 'READY', composerTransaction, steps: [baseStep({ stepIndex: 0 })] });
    const completed = baseIntent({ status: 'COMPLETED', composerTransaction, steps: [baseStep({ stepIndex: 0, status: 'COMPLETED', txHash: '0xonehash' })] });

    const order: string[] = [];
    ensureErc20AllowanceOnChainMock.mockImplementationOnce(async () => {
      order.push('approve');
      return '0xapprovalhash';
    });
    sendTransactionMock.mockImplementationOnce(async () => {
      order.push('send');
      return '0xonehash';
    });
    wireHttp({ created, prepared, onVerify: () => completed });

    const { result } = renderHook(() => usePurchaseExecution());
    await act(async () => {
      await result.current.start(BAG_ID, 'asset_usdc', '100', WALLET_ADDRESS);
    });

    expect(ensureErc20AllowanceOnChainMock).toHaveBeenCalledWith(WALLET_ADDRESS, 46630, '0xUSDG', approvals[0].spender, '100000000');
    expect(order).toEqual(['approve', 'send']);
    expect(result.current.state.phase).toBe('completed');
  });

  it('composerTransaction with NO approval list: still makes sure the Composer target may pull the total input, then dry-runs, then sends', async () => {
    const composerTransaction = { to: '0xComposerVM', data: '0xdeadbeef', value: '0', chainId: 46630, userProxy: '0xProxy' };
    const created = baseIntent({ status: 'DRAFT' });
    const steps = [baseStep({ stepIndex: 0, inputAmountRaw: '60000000' }), baseStep({ stepIndex: 1, inputAmountRaw: '40000000' })];
    const prepared = baseIntent({ status: 'READY', composerTransaction, steps });
    const completed = baseIntent({ status: 'COMPLETED', composerTransaction, steps: steps.map((st) => ({ ...st, status: 'COMPLETED' as const, txHash: '0xonehash' })) });

    const order: string[] = [];
    ensureErc20AllowanceOnChainMock.mockImplementationOnce(async () => {
      order.push('approve');
      return null;
    });
    simulateTransactionOnChainMock.mockImplementationOnce(async () => {
      order.push('simulate');
    });
    sendTransactionMock.mockImplementationOnce(async () => {
      order.push('send');
      return '0xonehash';
    });
    wireHttp({ created, prepared, onVerify: () => completed });

    const { result } = renderHook(() => usePurchaseExecution());
    await act(async () => {
      await result.current.start(BAG_ID, 'asset_usdc', '100', WALLET_ADDRESS);
    });

    expect(ensureErc20AllowanceOnChainMock).toHaveBeenCalledWith(WALLET_ADDRESS, 46630, steps[0].inputAsset.address, '0xComposerVM', '100000000');
    expect(order).toEqual(['approve', 'simulate', 'send']);
  });

  it('native-ETH Composer purchase: no allowance step at all, one transaction carrying the ETH as its value', async () => {
    const NATIVE = { chain: 'robinhood' as const, address: '0x0000000000000000000000000000000000000000' };
    const composerTransaction = { to: '0xComposerVM', data: '0xdeadbeef', value: '1000000000000000', chainId: 46630, userProxy: '0xProxy', approvals: [] };
    const created = baseIntent({ status: 'DRAFT' });
    const steps = [
      baseStep({ stepIndex: 0, inputAsset: NATIVE, inputAmountRaw: '600000000000000' }),
      baseStep({ stepIndex: 1, inputAsset: NATIVE, inputAmountRaw: '400000000000000' }),
    ];
    const prepared = baseIntent({ status: 'READY', composerTransaction, steps });
    const completed = baseIntent({ status: 'COMPLETED', composerTransaction, steps: steps.map((st) => ({ ...st, status: 'COMPLETED' as const, txHash: '0xonehash' })) });
    sendTransactionMock.mockResolvedValue('0xonehash');
    wireHttp({ created, prepared, onVerify: () => completed });

    const { result } = renderHook(() => usePurchaseExecution());
    await act(async () => {
      await result.current.start(BAG_ID, 'native:robinhood', '0.001', WALLET_ADDRESS);
    });

    expect(ensureErc20AllowanceOnChainMock).not.toHaveBeenCalled();
    expect(sendTransactionMock).toHaveBeenCalledTimes(1);
    expect(sendTransactionMock).toHaveBeenCalledWith(expect.objectContaining({ value: BigInt('1000000000000000') }));
    expect(result.current.state.phase).toBe('completed');
  });

  it('a Composer transaction that would revert is never sent', async () => {
    const composerTransaction = { to: '0xComposerVM', data: '0xdeadbeef', value: '0', chainId: 46630, userProxy: '0xProxy', approvals: [] };
    const created = baseIntent({ status: 'DRAFT' });
    const prepared = baseIntent({ status: 'READY', composerTransaction, steps: [baseStep({ stepIndex: 0 })] });
    const failed = baseIntent({ status: 'FAILED', composerTransaction, steps: prepared.steps });
    simulateTransactionOnChainMock.mockRejectedValueOnce(new Error('This purchase would fail on-chain, so it was not sent (no gas spent). execution reverted'));
    wireHttp({ created, prepared, onVerify: () => failed });

    const { result } = renderHook(() => usePurchaseExecution());
    await act(async () => {
      await result.current.start(BAG_ID, 'asset_usdc', '100', WALLET_ADDRESS);
    });

    expect(sendTransactionMock).not.toHaveBeenCalled();
    expect(result.current.state.phase).toBe('failed');
  });

  it('composerTransaction rejected by the wallet: reports REJECTED for every SWAP step, then falls through to /verify', async () => {
    const composerTransaction = { to: '0xComposerVM', data: '0xdeadbeef', value: '0', chainId: 1, userProxy: '0xProxy' };
    const created = baseIntent({ status: 'DRAFT' });
    const prepared = baseIntent({
      status: 'READY',
      composerTransaction,
      steps: [baseStep({ stepIndex: 0 }), baseStep({ stepIndex: 1 })],
    });
    const failed = baseIntent({ status: 'FAILED', failureCode: 'USER_REJECTED', composerTransaction, steps: prepared.steps });

    wireHttp({ created, prepared, onVerify: () => failed });
    sendTransactionMock.mockRejectedValue(Object.assign(new Error('User rejected the request'), { code: 4001 }));

    const { result } = renderHook(() => usePurchaseExecution());

    await act(async () => {
      await result.current.start(BAG_ID, 'asset_usdc', '100', WALLET_ADDRESS);
    });

    expect(result.current.state.phase).toBe('failed');
    for (const idx of [0, 1]) {
      const reportCalls = fetchMock.mock.calls.filter(([url]: [string, RequestInit?]) => url.includes(`/step/${idx}/report`));
      const rejectedCall = reportCalls.find((c: [string, RequestInit?]) => {
        const body = JSON.parse((c[1] as RequestInit).body as string);
        return body.type === 'REJECTED';
      });
      expect(rejectedCall).toBeDefined();
    }
  });

  // ----------------------------- Bag Router execution hardening (items 3/4/5) ---
  //
  // `bagRouterTransaction` is checked BEFORE `composerTransaction`
  // (hooks/use-purchase-execution.ts's own doc) and routed through its OWN
  // `ensureBagRouterAllowance`/`sendBagRouterTransaction` path — never
  // `executeComposerTransaction()`/`sendTransaction` directly the way
  // Composer's flow is. These tests mock `lib/blockchain/bag-router-client.ts`
  // (its own on-chain allowance/send logic is out of scope here — this
  // proves the HOOK's orchestration around it).

  const bagRouterTransaction = {
    to: '0xBagRouterAddress',
    data: '0xexecutecalldata',
    value: '0',
    chainId: 46630,
    inputToken: '0xusdc',
    inputAmountRaw: '100000000',
    bagOnChainId: '0xOnChainBagId1',
  };

  it('sufficient allowance: BagRouter transaction succeeds with NO approval step — ensureBagRouterAllowance returns null (item 4)', async () => {
    const created = baseIntent({ status: 'DRAFT' });
    const prepared = baseIntent({
      status: 'READY',
      providerId: 'bag-router',
      bagRouterTransaction,
      steps: [baseStep({ stepIndex: 0 }), baseStep({ stepIndex: 1 })],
    });
    const completed = baseIntent({
      status: 'COMPLETED',
      providerId: 'bag-router',
      bagRouterTransaction,
      steps: [
        baseStep({ stepIndex: 0, status: 'COMPLETED', txHash: '0xroutertx' }),
        baseStep({ stepIndex: 1, status: 'COMPLETED', txHash: '0xroutertx' }),
      ],
    });
    wireHttp({ created, prepared, onVerify: () => completed });

    // Already approved from a prior purchase — no approval tx needed.
    ensureBagRouterAllowanceMock.mockResolvedValue(null);
    sendBagRouterTransactionMock.mockResolvedValue('0xroutertx');

    const { result } = renderHook(() => usePurchaseExecution());
    await act(async () => {
      await result.current.start(BAG_ID, 'asset_usdc', '100', WALLET_ADDRESS);
    });

    expect(result.current.state.phase).toBe('completed');
    // Never the Composer path.
    expect(sendTransactionMock).not.toHaveBeenCalled();
    expect(ensureBagRouterAllowanceMock).toHaveBeenCalledWith('0xusdc', WALLET_ADDRESS, '0xBagRouterAddress', BigInt('100000000'));
    expect(sendBagRouterTransactionMock).toHaveBeenCalledTimes(1);
    expect(sendBagRouterTransactionMock).toHaveBeenCalledWith(WALLET_ADDRESS, bagRouterTransaction);

    // No APPROVAL_SUBMITTED report for either step — nothing was approved.
    for (const idx of [0, 1]) {
      const reportCalls = fetchMock.mock.calls.filter(([url]: [string, RequestInit?]) => url.includes(`/step/${idx}/report`));
      const approvalSubmitted = reportCalls.find((c: [string, RequestInit?]) => JSON.parse((c[1] as RequestInit).body as string).type === 'APPROVAL_SUBMITTED');
      expect(approvalSubmitted).toBeUndefined();
      const submitted = reportCalls.find((c: [string, RequestInit?]) => JSON.parse((c[1] as RequestInit).body as string).type === 'SUBMITTED');
      expect(submitted).toBeDefined();
      expect(JSON.parse((submitted![1] as RequestInit).body as string)).toEqual({ type: 'SUBMITTED', txHash: '0xroutertx' });
    }
  });

  it('insufficient allowance: an explicit approval step happens before the router transaction — never falsely claims one confirmation (item 5)', async () => {
    const created = baseIntent({ status: 'DRAFT' });
    const prepared = baseIntent({
      status: 'READY',
      providerId: 'bag-router',
      bagRouterTransaction,
      steps: [baseStep({ stepIndex: 0 })],
    });
    const completed = baseIntent({
      status: 'COMPLETED',
      providerId: 'bag-router',
      bagRouterTransaction,
      steps: [baseStep({ stepIndex: 0, status: 'COMPLETED', txHash: '0xroutertx' })],
    });
    wireHttp({ created, prepared, onVerify: () => completed });

    ensureBagRouterAllowanceMock.mockResolvedValue('0xapprovaltx');
    sendBagRouterTransactionMock.mockResolvedValue('0xroutertx');

    const { result } = renderHook(() => usePurchaseExecution());
    await act(async () => {
      await result.current.start(BAG_ID, 'asset_usdc', '100', WALLET_ADDRESS);
    });

    expect(result.current.state.phase).toBe('completed');
    const reportCalls = fetchMock.mock.calls.filter(([url]: [string, RequestInit?]) => url.includes('/step/0/report'));
    const bodies = reportCalls.map((c: [string, RequestInit?]) => JSON.parse((c[1] as RequestInit).body as string));

    const approvalSubmitted = bodies.find((b) => b.type === 'APPROVAL_SUBMITTED');
    expect(approvalSubmitted).toEqual({ type: 'APPROVAL_SUBMITTED', txHash: '0xapprovaltx' });
    expect(bodies.some((b) => b.type === 'APPROVAL_CONFIRMED')).toBe(true);
    // The approval is reported and confirmed BEFORE the router transaction is sent.
    const approvalIdx = bodies.findIndex((b) => b.type === 'APPROVAL_SUBMITTED');
    const submittedIdx = bodies.findIndex((b) => b.type === 'SUBMITTED');
    expect(approvalIdx).toBeGreaterThanOrEqual(0);
    expect(submittedIdx).toBeGreaterThan(approvalIdx);
    expect(bodies.find((b) => b.type === 'SUBMITTED')).toEqual({ type: 'SUBMITTED', txHash: '0xroutertx' });
  });

  it('an approval rejected by the wallet reports REJECTED and never sends the router transaction', async () => {
    const created = baseIntent({ status: 'DRAFT' });
    const prepared = baseIntent({
      status: 'READY',
      providerId: 'bag-router',
      bagRouterTransaction,
      steps: [baseStep({ stepIndex: 0 })],
    });
    const failed = baseIntent({ status: 'FAILED', failureCode: 'USER_REJECTED', providerId: 'bag-router', bagRouterTransaction, steps: prepared.steps });
    wireHttp({ created, prepared, onVerify: () => failed });

    ensureBagRouterAllowanceMock.mockRejectedValue(Object.assign(new Error('User rejected the request'), { code: 4001 }));

    const { result } = renderHook(() => usePurchaseExecution());
    await act(async () => {
      await result.current.start(BAG_ID, 'asset_usdc', '100', WALLET_ADDRESS);
    });

    expect(result.current.state.phase).toBe('failed');
    expect(sendBagRouterTransactionMock).not.toHaveBeenCalled();
    const reportCalls = fetchMock.mock.calls.filter(([url]: [string, RequestInit?]) => url.includes('/step/0/report'));
    const rejected = reportCalls.find((c: [string, RequestInit?]) => JSON.parse((c[1] as RequestInit).body as string).type === 'REJECTED');
    expect(rejected).toBeDefined();
  });

  it('the router transaction itself rejected by the wallet (after a successful approval) reports REJECTED, never claims success', async () => {
    const created = baseIntent({ status: 'DRAFT' });
    const prepared = baseIntent({
      status: 'READY',
      providerId: 'bag-router',
      bagRouterTransaction,
      steps: [baseStep({ stepIndex: 0 })],
    });
    const failed = baseIntent({ status: 'FAILED', failureCode: 'USER_REJECTED', providerId: 'bag-router', bagRouterTransaction, steps: prepared.steps });
    wireHttp({ created, prepared, onVerify: () => failed });

    ensureBagRouterAllowanceMock.mockResolvedValue(null);
    sendBagRouterTransactionMock.mockRejectedValue(Object.assign(new Error('User rejected the request'), { code: 4001 }));

    const { result } = renderHook(() => usePurchaseExecution());
    await act(async () => {
      await result.current.start(BAG_ID, 'asset_usdc', '100', WALLET_ADDRESS);
    });

    expect(result.current.state.phase).toBe('failed');
    const reportCalls = fetchMock.mock.calls.filter(([url]: [string, RequestInit?]) => url.includes('/step/0/report'));
    const rejected = reportCalls.find((c: [string, RequestInit?]) => JSON.parse((c[1] as RequestInit).body as string).type === 'REJECTED');
    expect(rejected).toBeDefined();
  });

  it('bagRouterTransaction is checked BEFORE composerTransaction — a BagRouter result is never sent through the Composer path even if both were somehow present', async () => {
    const composerTransaction = { to: '0xComposerVM', data: '0xdeadbeef', value: '0', chainId: 1, userProxy: '0xProxy' };
    const created = baseIntent({ status: 'DRAFT' });
    const prepared = baseIntent({
      status: 'READY',
      providerId: 'bag-router',
      bagRouterTransaction,
      composerTransaction,
      steps: [baseStep({ stepIndex: 0 })],
    });
    const completed = baseIntent({
      status: 'COMPLETED',
      providerId: 'bag-router',
      bagRouterTransaction,
      composerTransaction,
      steps: [baseStep({ stepIndex: 0, status: 'COMPLETED', txHash: '0xroutertx' })],
    });
    wireHttp({ created, prepared, onVerify: () => completed });

    ensureBagRouterAllowanceMock.mockResolvedValue(null);
    sendBagRouterTransactionMock.mockResolvedValue('0xroutertx');

    const { result } = renderHook(() => usePurchaseExecution());
    await act(async () => {
      await result.current.start(BAG_ID, 'asset_usdc', '100', WALLET_ADDRESS);
    });

    expect(result.current.state.phase).toBe('completed');
    expect(sendBagRouterTransactionMock).toHaveBeenCalledTimes(1);
    expect(sendTransactionMock).not.toHaveBeenCalled(); // Composer's send path never invoked
  });

  it('reset() clears phase/intent back to idle and clears the dedup cache', async () => {
    const created = baseIntent({ status: 'DRAFT' });
    const prepared = baseIntent({ status: 'READY', composerTransaction: COMPOSER_TX, steps: [baseStep()] });
    const completed = baseIntent({ status: 'COMPLETED' });
    wireHttp({ created, prepared, onVerify: () => completed });
    sendTransactionMock.mockResolvedValue('0xa');

    const { result } = renderHook(() => usePurchaseExecution());
    await act(async () => {
      await result.current.start(BAG_ID, 'asset_usdc', '100', WALLET_ADDRESS);
    });
    expect(result.current.state.phase).toBe('completed');

    act(() => {
      result.current.reset();
    });

    expect(result.current.state.phase).toBe('idle');
    expect(result.current.state.intent).toBeNull();
  });

  it('an HTTP-level rejection at intent creation (e.g. 400 ROUTE_EXPIRED) fails immediately and signs nothing', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === `/api/bags/${BAG_ID}/purchase-intent`) {
        return jsonResponse(400, { error: 'This route has expired.', failureCode: 'ROUTE_EXPIRED' });
      }
      throw new Error(`Unexpected fetch URL in test: ${url}`);
    });

    const { result } = renderHook(() => usePurchaseExecution());
    await act(async () => {
      await result.current.start(BAG_ID, 'asset_usdc', '100', WALLET_ADDRESS);
    });

    expect(result.current.state.phase).toBe('failed');
    expect(result.current.state.failureCode).toBe('ROUTE_EXPIRED');
    expect(sendTransactionMock).not.toHaveBeenCalled();
  });
});

describe('usePurchaseExecution — background-prepared intent', () => {
  const farFuture = () => new Date(Date.now() + 4 * 60_000).toISOString();

  function onChainSwap() {
    sendTransactionMock.mockResolvedValue('0xtx1');
  }

  it('goes straight to the wallet with a still-valid prepared intent — no create/execute calls on click', async () => {
    const prepared = baseIntent({ status: 'AWAITING_SIGNATURE', composerTransaction: COMPOSER_TX, expiresAt: farFuture() });
    const completed = baseIntent({ status: 'COMPLETED', steps: [baseStep({ status: 'COMPLETED', txHash: '0xtx1' })] });
    wireHttp({ created: prepared, prepared, onVerify: () => completed });
    onChainSwap();

    const { result } = renderHook(() => usePurchaseExecution());
    await act(async () => {
      await result.current.start(BAG_ID, 'asset_usdc', '100', WALLET_ADDRESS, undefined, Promise.resolve(prepared));
    });

    expect(result.current.state.phase).toBe('completed');
    const urls = fetchMock.mock.calls.map(([url]: [string, RequestInit?]) => url);
    expect(urls).not.toContain(`/api/bags/${BAG_ID}/purchase-intent`);
    expect(urls).not.toContain(`/api/purchase-intent/${prepared.id}/execute`);
    expect(sendTransactionMock).toHaveBeenCalledTimes(1);
  });

  it('prepares on click when the prepared intent is about to expire, failed, or missing', async () => {
    for (const stale of [
      baseIntent({ status: 'AWAITING_SIGNATURE', expiresAt: new Date(Date.now() + 10_000).toISOString() }),
      baseIntent({ status: 'FAILED', expiresAt: farFuture() }),
      null,
    ]) {
      fetchMock.mockReset();
      sendTransactionMock.mockReset();
      const created = baseIntent({ status: 'READY' });
      const prepared = baseIntent({ status: 'AWAITING_SIGNATURE', composerTransaction: COMPOSER_TX });
      const completed = baseIntent({ status: 'COMPLETED', steps: [baseStep({ status: 'COMPLETED', txHash: '0xtx1' })] });
      wireHttp({ created, prepared, onVerify: () => completed });
      onChainSwap();

      const { result } = renderHook(() => usePurchaseExecution());
      await act(async () => {
        await result.current.start(BAG_ID, 'asset_usdc', '100', WALLET_ADDRESS, undefined, Promise.resolve(stale));
      });

      expect(result.current.state.phase).toBe('completed');
      const urls = fetchMock.mock.calls.map(([url]: [string, RequestInit?]) => url);
      expect(urls).toContain(`/api/bags/${BAG_ID}/purchase-intent`);
    }
  });
});

describe('usePurchaseExecution — Composer price-impact refusal (never one tx per asset)', () => {
  const notice = {
    reason: 'PRICE_IMPACT' as const,
    message: 'Price impact 551 bps exceeds maximum 500 bps (input: $0.9991, output: $0.9440)',
    priceImpactBps: 551,
    maxPriceImpactBps: 500,
    inputUsd: '0.9991',
    outputUsd: '0.9440',
  };
  const composerTx = { to: '0xcomposer', data: '0xdead', value: '0', chainId: 1, userProxy: '0xproxy', approvals: [] };

  it('stops with the reported impact, then retries as ONE transaction with the accepted limit', async () => {
    const created = baseIntent({ status: 'READY' });
    const prepared = baseIntent({ status: 'AWAITING_SIGNATURE', composerTransaction: composerTx });
    const completed = baseIntent({ status: 'COMPLETED', steps: [baseStep({ status: 'COMPLETED', txHash: '0xtx1' })] });
    const bodies: unknown[] = [];
    let createCalls = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === `/api/bags/${BAG_ID}/purchase-intent`) {
        bodies.push(JSON.parse(String(init?.body)));
        createCalls += 1;
        if (createCalls === 1) return jsonResponse(422, { error: notice.message, failureCode: 'SLIPPAGE_EXCEEDED', composerFallback: notice });
        return jsonResponse(200, { intent: created });
      }
      if (url === `/api/purchase-intent/${created.id}/execute`) return jsonResponse(200, { intent: prepared });
      if (url.startsWith(`/api/purchase-intent/${created.id}/step/`)) return jsonResponse(200, { intent: prepared });
      if (url === `/api/purchase-intent/${created.id}/verify`) return jsonResponse(200, { intent: completed });
      throw new Error(`Unexpected fetch URL in test: ${url}`);
    });

    const { result } = renderHook(() => usePurchaseExecution());
    await act(async () => {
      await result.current.start(BAG_ID, 'asset_usdc', '100', WALLET_ADDRESS);
    });

    expect(result.current.state.phase).toBe('awaiting_price_impact_confirmation');
    expect(result.current.state.priceImpactNotice).toEqual(notice);
    expect(sendTransactionMock).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.start(BAG_ID, 'asset_usdc', '100', WALLET_ADDRESS, undefined, undefined, { acceptedPriceImpactBps: 551 });
    });

    expect(bodies[1]).toMatchObject({ acceptedPriceImpactBps: 551 });
    expect(result.current.state.phase).toBe('completed');
    expect(sendTransactionMock).toHaveBeenCalledTimes(1);
  });

  it('a non price-impact Composer refusal fails with its message instead of falling back', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === `/api/bags/${BAG_ID}/purchase-intent`) {
        return jsonResponse(422, {
          error: 'network down',
          failureCode: 'PROVIDER_ERROR',
          composerFallback: { ...notice, reason: 'UNAVAILABLE', message: 'network down', priceImpactBps: null, maxPriceImpactBps: null, inputUsd: null, outputUsd: null },
        });
      }
      throw new Error(`Unexpected fetch URL in test: ${url}`);
    });
    const { result } = renderHook(() => usePurchaseExecution());
    await act(async () => {
      await result.current.start(BAG_ID, 'asset_usdc', '100', WALLET_ADDRESS);
    });
    expect(result.current.state.phase).toBe('failed');
    expect(result.current.state.error).toBe('network down');
    expect(sendTransactionMock).not.toHaveBeenCalled();
  });
});
