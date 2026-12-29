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

  it('puts the earlier trades in front of every call, and answers for all of them once', async () => {
    const seen: { first: number[]; inOrder: number }[] = [];
    const echo = node([]);
    const spy = {
      call: async (request: { data?: Hex }) => {
        const [queries, inOrder] = decodeFunctionData({ abi: BAG_COMPOSER_QUOTER_ABI, data: request.data! }).args as unknown as [RouteQuery[], bigint];
        seen.push({ first: queries.slice(0, 2).map((q) => Number(q.amountIn)), inOrder: Number(inOrder) });
        return echo.call(request);
      },
    };
    const queries = Array.from({ length: 100 }, (_, i) => query(i + 1));
    const out = await createRouteQuoter(spy as never, COMPOSER_VENUES.base)(queries, 2);
    expect(out).toEqual(queries.map((q) => q.amountIn));
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.every((c) => c.inOrder === 2 && c.first[0] === 1 && c.first[1] === 2)).toBe(true);
  });

  it('throws, without retrying in halves, when the node cannot be reached', async () => {
    let calls = 0;
    const down = { call: async () => { calls++; throw new BaseError('call failed', { cause: new HttpRequestError({ url: 'http://node' }) }); } };
    await expect(createRouteQuoter(down as never, COMPOSER_VENUES.base)([query(1), query(2)])).rejects.toThrow();
    expect(calls).toBe(1);
  });
});
