import { describe, expect, it } from 'vitest';
import { BaseError, HttpRequestError, decodeFunctionData, encodeFunctionResult, zeroAddress, type Hex } from 'viem';
import { BAG_COMPOSER_QUOTER_ABI } from '../abi';
import { COMPOSER_VENUES } from '../config';
import { createRouteQuoter, type RouteQuery } from '../quoter';

const query = (n: number): RouteQuery => ({ tokenIn: zeroAddress, amountIn: BigInt(n), hops: [] });
/** Echoes amounts back; a call holding any query in `poison` runs out of gas. */
const node = (poison: number[], calls: number[] = []) => ({
  call: async ({ data }: { data?: Hex }) => {
    const { args } = decodeFunctionData({ abi: BAG_COMPOSER_QUOTER_ABI, data: data! });
    const amounts = (args as unknown as [RouteQuery[]])[0].map((q) => q.amountIn);
    calls.push(amounts.length);
    if (amounts.some((a) => poison.includes(Number(a)))) throw new BaseError('execution reverted');
    return { data: encodeFunctionResult({ abi: BAG_COMPOSER_QUOTER_ABI, functionName: 'quote', result: amounts }) };
  },
});

describe('createRouteQuoter', () => {
  it('leaves out only the pools that exhaust the call', async () => {
    const queries = Array.from({ length: 100 }, (_, i) => query(i + 1));
    const out = await createRouteQuoter(node([7, 70]) as never, COMPOSER_VENUES.base)(queries);
    expect(out.map(Number)).toEqual(queries.map((q) => ([7, 70].includes(Number(q.amountIn)) ? 0 : Number(q.amountIn))));
  });

  it('throws, without retrying in halves, when the node cannot be reached', async () => {
    let calls = 0;
    const down = { call: async () => { calls++; throw new BaseError('call failed', { cause: new HttpRequestError({ url: 'http://node' }) }); } };
    await expect(createRouteQuoter(down as never, COMPOSER_VENUES.base)([query(1), query(2)])).rejects.toThrow();
    expect(calls).toBe(1);
  });
});
