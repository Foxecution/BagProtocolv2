import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, encodeEventTopics, erc20Abi, type Hex, type Log } from 'viem';
import { BAG_ARRIVAL_ABI } from '@/lib/bag-arrival/order';
import { orderVersion, readPurchase, signOrder } from '../arrival-purchase';

const at = (c: string) => `0x${c.repeat(40)}` as Hex;
const [OWNER, USDC, AAA, BBB, ARRIVAL, VAULT, COMPOSER] = ['1', '2', '3', '4', '5', '6', '7'].map(at);
const share = (tokenOut: Hex, bps: number) => ({ bps: BigInt(bps), tokenOut, minOut: BigInt(1), hops: [] });
const plan = { owner: OWNER, tokenIn: USDC, minAmountIn: BigInt(100), shares: [share(AAA, 3333), share(BBB, 3333), share(USDC, 3334)], deadline: BigInt(2_000_000_000) };

process.env.SESSION_SECRET = 'a test secret that is long enough to be used';

describe('an order this server planned', () => {
  it('is recognised for its own Bag and version only', () => {
    const order = signOrder('bag', 'base', 7, plan);
    expect(orderVersion('bag', 'base', order)).toBe(7);
    expect(orderVersion('other', 'base', order)).toBeNull();
    expect(orderVersion('bag', 'arbitrum', order)).toBeNull();
    expect(orderVersion('bag', 'base', { ...order, nonce: `0x00000008${order.nonce.slice(10)}` })).toBeNull();
    expect(signOrder('bag', 'base', 7, plan).nonce).not.toBe(order.nonce);
  });

  it('is not recognised once anything in it was changed', () => {
    const order = signOrder('bag', 'base', 7, plan);
    const ownPool = { venue: 0, nativeEth: false, tokenOut: AAA, fee: 500, tickSpacing: 0, hooks: at('0') };
    expect(orderVersion('bag', 'base', { ...order, shares: [{ ...order.shares[0], hops: [ownPool] }, ...order.shares.slice(1)] })).toBeNull();
    expect(orderVersion('bag', 'base', { ...order, owner: BBB })).toBeNull();
    expect(orderVersion('bag', 'base', { ...order, minAmountIn: BigInt(101) })).toBeNull();
  });
});

describe('reading what was bought', () => {
  const order = signOrder('bag', 'base', 1, plan);
  const moved = (token: Hex, from: Hex, to: Hex, value: number) => ({ address: token, topics: encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer', args: { from, to } }), data: encodeAbiParameters([{ type: 'uint256' }], [BigInt(value)]) }) as unknown as Log;
  const executed = (address: Hex, owner = OWNER, vault = VAULT) => ({ address, topics: encodeEventTopics({ abi: BAG_ARRIVAL_ABI, eventName: 'Executed', args: { owner, vault } }), data: '0x' }) as unknown as Log;
  const logs = [moved(USDC, COMPOSER, VAULT, 101), moved(USDC, VAULT, COMPOSER, 66), moved(AAA, VAULT, OWNER, 500), moved(AAA, COMPOSER, OWNER, 9), moved(BBB, VAULT, OWNER, 700), moved(USDC, VAULT, OWNER, 35)];

  it('counts only what the order’s own address spent and delivered', () => {
    const got = readPurchase([...logs, executed(ARRIVAL)], ARRIVAL, VAULT, order)!;
    expect(got.spent).toBe(BigInt(101));
    expect(got.fills.map((f) => [f.inputRaw, f.outputRaw])).toEqual([[33, 500], [33, 700], [35, 35]].map((p) => p.map(BigInt)));
  });

  it('needs the purchase itself, from BAG’s own contract', () => {
    expect(readPurchase(logs, ARRIVAL, VAULT, order)).toBeNull();
    expect(readPurchase([...logs, executed(COMPOSER)], ARRIVAL, VAULT, order)).toBeNull();
    expect(readPurchase([...logs, executed(ARRIVAL, OWNER, BBB)], ARRIVAL, VAULT, order)).toBeNull();
  });
});
