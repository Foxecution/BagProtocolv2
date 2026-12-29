import { beforeEach, describe, expect, it, vi } from 'vitest';

// Security invariant: a successful transaction that is NOT this intent's own execution must never verify. That the
// right token arrived is not proof of anything on its own.

const getTransactionMock = vi.fn();
const getTransactionReceiptMock = vi.fn();

vi.mock('@/lib/blockchain/rpc/clients', () => ({
  hasRpcEndpoint: () => true,
  getChainPublicClient: () => ({
    getTransaction: (...args: unknown[]) => getTransactionMock(...args),
    getTransactionReceipt: (...args: unknown[]) => getTransactionReceiptMock(...args),
  }),
}));

const { trackStepStatus } = await import('../step-status');

const WALLET = '0x1111111111111111111111111111111111111111';
const ATTACKER = '0x9999999999999999999999999999999999999999';
const USDC = '0x2222222222222222222222222222222222222222';
const WETH = '0x3333333333333333333333333333333333333333';

const input = {
  txHash: `0x${'ab'.repeat(32)}`,
  sourceChain: 'base' as const,
  destinationChain: 'base' as const,
  expectedOutputAsset: { chain: 'base' as const, address: WETH },
  expectedWallet: WALLET,
  expectedInputAsset: { chain: 'base' as const, address: USDC },
  expectedInputAmountRaw: '1000000000',
  minOutputRaw: '400000000000000000',
};

const pad = (addr: string) => `0x${addr.slice(2).toLowerCase().padStart(64, '0')}`;
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const transfer = (token: string, from: string, to: string, value: bigint) => ({
  address: token,
  topics: [TRANSFER_TOPIC, pad(from), pad(to)],
  data: `0x${value.toString(16).padStart(64, '0')}`,
});
const ROUTER = '0x4444444444444444444444444444444444444444';

function mined(logs: ReturnType<typeof transfer>[], opts: { from?: string; status?: string } = {}) {
  getTransactionReceiptMock.mockResolvedValue({ status: opts.status ?? 'success', logs });
  getTransactionMock.mockResolvedValue({ from: opts.from ?? WALLET, value: BigInt(0) });
}

beforeEach(() => {
  getTransactionMock.mockReset();
  getTransactionReceiptMock.mockReset();
});

describe('trackStepStatus', () => {
  it('verifies the intent\'s own swap from its receipt', async () => {
    mined([transfer(USDC, WALLET, ROUTER, BigInt(1000000000)), transfer(WETH, ROUTER, WALLET, BigInt('420000000000000000'))]);
    expect(await trackStepStatus(input)).toMatchObject({ kind: 'DONE', matchesExpectedAsset: true, receivedAmountRaw: '420000000000000000' });
  });

  it('stays pending while the transaction is not mined', async () => {
    getTransactionReceiptMock.mockRejectedValue(new Error('not found'));
    expect(await trackStepStatus(input)).toEqual({ kind: 'PENDING', substatus: null });
  });

  it('fails a reverted transaction', async () => {
    mined([], { status: 'reverted' });
    expect(await trackStepStatus(input)).toMatchObject({ kind: 'FAILED', failureCode: 'TRANSACTION_REVERTED' });
  });

  it('never verifies a step between two networks', async () => {
    expect(await trackStepStatus({ ...input, destinationChain: 'arbitrum' })).toMatchObject({ kind: 'FAILED', failureCode: 'VERIFICATION_FAILED' });
  });

  const rejects: [string, () => void][] = [
    ['sent by someone else', () => mined([transfer(USDC, ATTACKER, ROUTER, BigInt(1000000000)), transfer(WETH, ROUTER, WALLET, BigInt('420000000000000000'))], { from: ATTACKER })],
    ['spent less than the step', () => mined([transfer(USDC, WALLET, ROUTER, BigInt(1)), transfer(WETH, ROUTER, WALLET, BigInt('420000000000000000'))])],
    ['delivered nothing to the wallet', () => mined([transfer(USDC, WALLET, ROUTER, BigInt(1000000000)), transfer(WETH, ROUTER, ATTACKER, BigInt('420000000000000000'))])],
    ['delivered below the minimum', () => mined([transfer(USDC, WALLET, ROUTER, BigInt(1000000000)), transfer(WETH, ROUTER, WALLET, BigInt(1))])],
  ];
  for (const [label, setup] of rejects) {
    it(`rejects a receipt that ${label}`, async () => {
      setup();
      expect(await trackStepStatus(input)).toMatchObject({ kind: 'FAILED', failureCode: 'VERIFICATION_FAILED' });
    });
  }
});

describe('trackStepStatus — a native-ETH payment step', () => {
  const ethInput = { ...input, expectedInputAsset: { chain: 'base' as const, address: `0x${'0'.repeat(40)}` }, expectedInputAmountRaw: '50000000000000000' };

  it('counts the ETH sent with the transaction, and only that', async () => {
    const received = transfer(WETH, ROUTER, WALLET, BigInt('420000000000000000'));
    getTransactionReceiptMock.mockResolvedValue({ status: 'success', logs: [received] });
    getTransactionMock.mockResolvedValue({ from: WALLET, value: BigInt('50000000000000000') });
    expect(await trackStepStatus(ethInput)).toMatchObject({ kind: 'DONE', receivedAmountRaw: '420000000000000000' });
    getTransactionMock.mockResolvedValue({ from: WALLET, value: BigInt(1) });
    expect(await trackStepStatus(ethInput)).toMatchObject({ kind: 'FAILED', failureCode: 'VERIFICATION_FAILED' });
    mined([transfer(USDC, WALLET, ROUTER, BigInt('50000000000000000')), received]);
    expect(await trackStepStatus(ethInput)).toMatchObject({ kind: 'FAILED', failureCode: 'VERIFICATION_FAILED' });
  });
});
