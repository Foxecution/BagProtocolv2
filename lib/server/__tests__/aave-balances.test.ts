import { describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/server/wallet-holdings', () => ({ MULTICALL3_ADDRESS: '0xcA11bde05977b3631167028862bE2a173976CA11' }));
import { heldRaw, readHeldBalancesAtBlock } from '../aave-balances';
import { hasDepositsNeededBy, observeUserHoldings, sellableHoldingsForBag, valueUserPositions } from '../position-valuation';

const WETH = '0x4200000000000000000000000000000000000006';
const A_WETH = '0x73a5bB60b0B0fc35710DDc0ea9c407031E31Bdbb';
const OTHER = '0x00000000000000000000000000000000000000b2';
const user = { userId: 'u1', walletAddress: '0x1111111111111111111111111111111111111111' };
const client = (b: Record<string, bigint | 'fail'>) =>
  ({
    getChainId: async () => 84532,
    getBlockNumber: async () => BigInt(1),
    multicall: async ({ contracts }: { contracts: { address: string }[] }) => contracts.map((c) => (b[c.address] === 'fail' ? { status: 'failure' } : { status: 'success', result: b[c.address] ?? BigInt(0) })),
  }) as never;
const admin = (quantity: string) => ({ from: () => ({ select: () => ({ eq: async () => ({ data: [{ bag_id: 'x', chain: 'base', address: WETH, decimals: 18, quantity_raw: quantity }], error: null }) }) }) }) as never;

describe('tokens deposited in Aave', () => {
  it('are read next to the wallet balance, each asset with its own aToken', async () => {
    const r = await readHeldBalancesAtBlock(client({ [OTHER]: BigInt(7), [WETH]: BigInt(3), [A_WETH]: BigInt(40) }), 'base', user.walletAddress, [{ address: OTHER }, { address: WETH }], BigInt(1));
    expect(r).toEqual([{ walletRaw: BigInt(7), depositedRaw: BigInt(0) }, { walletRaw: BigInt(3), depositedRaw: BigInt(40) }]);
  });
  it('an unreadable aToken balance is unknown, never zero', async () => {
    expect(await readHeldBalancesAtBlock(client({ [WETH]: BigInt(3), [A_WETH]: 'fail' }), 'base', user.walletAddress, [{ address: WETH }], BigInt(1))).toEqual([null]);
  });
  it("Aave's one-unit rounding is not a shortfall; an empty deposit adds nothing", () => {
    expect(heldRaw({ walletRaw: BigInt(0), depositedRaw: BigInt(99) })).toBeGreaterThanOrEqual(BigInt(100));
    expect(heldRaw({ walletRaw: BigInt(5), depositedRaw: BigInt(0) })).toBe(BigInt(5));
  });
  it('count as held (no drift) but cannot be sold before they are withdrawn', async () => {
    const c = client({ [WETH]: BigInt(10), [A_WETH]: BigInt(90) });
    const o = await observeUserHoldings(admin('100'), c, user);
    expect(sellableHoldingsForBag(o, 'x')![0].sellableRaw).toBe('10');
    expect(hasDepositsNeededBy(o, 'x')).toBe(true);
    const v = await valueUserPositions(admin('100'), c, { getPrice: async () => ({ price: '1' }) } as never, user);
    expect(v.get('x')!.hasDrift).toBe(false);
  });
  it('do not block a Bag whose tokens are all in the wallet', async () => {
    const o = await observeUserHoldings(admin('100'), client({ [WETH]: BigInt(100), [A_WETH]: BigInt(90) }), user);
    expect(hasDepositsNeededBy(o, 'x')).toBe(false);
  });
});
