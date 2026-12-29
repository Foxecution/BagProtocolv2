import { BaseError, HttpRequestError, TimeoutError, decodeFunctionResult, encodeDeployData, encodeFunctionData, zeroAddress, type Hex, type PublicClient } from 'viem';
import { BAG_COMPOSER_QUOTER_ABI, type Hop } from './abi';
import type { ComposerVenues } from './config';
import { BAG_COMPOSER_QUOTER_BYTECODE } from './quoter-bytecode';

// Live quotes straight from the pools. The quoter contract is not deployed anywhere: its creation code travels with
// the eth_call, so quoting needs a node and nothing else, and the address it quotes with cannot go stale.

export interface RouteQuery {
  tokenIn: Hex;
  amountIn: bigint;
  hops: Hop[];
}

/**
 * Amount out per query; 0 when the route does not exist or cannot take the whole input. The first `inOrder` queries
 * (default none) run one after another like the legs of one transaction, and each later one on top of all of those.
 */
export type QuoteRoutes = (queries: RouteQuery[], inOrder?: number) => Promise<bigint[]>;

/** About 0.15M gas per healthy pool: well inside the 50M a node allows one eth_call. */
export const QUERIES_PER_CALL = 60;

export function constructorArgs(venues: ComposerVenues) {
  return [venues.weth, venues.poolManager ?? zeroAddress, venues.factories.map(({ factory, byTickSpacing }) => ({ factory, byTickSpacing }))] as const;
}

export function createRouteQuoter(client: Pick<PublicClient, 'call'>, venues: ComposerVenues): QuoteRoutes {
  const code = encodeDeployData({ abi: BAG_COMPOSER_QUOTER_ABI, bytecode: BAG_COMPOSER_QUOTER_BYTECODE, args: constructorArgs(venues) });
  const ask = async (before: RouteQuery[], queries: RouteQuery[]): Promise<bigint[]> => {
    const all = [...before, ...queries];
    const { data } = await client.call({ code, data: encodeFunctionData({ abi: BAG_COMPOSER_QUOTER_ABI, functionName: 'quote', args: [all, BigInt(before.length)] }) });
    if (!data || data === '0x') throw new Error('The network node returned no quote.');
    const amounts = decodeFunctionResult({ abi: BAG_COMPOSER_QUOTER_ABI, functionName: 'quote', data });
    if (amounts.length !== all.length) throw new Error('The network node returned an incomplete quote.');
    return [...amounts];
  };
  // An empty pool makes a swap walk its whole price range and burn the 5M gas each query may use, and anyone can open
  // one. When such pools use up a call, its halves are asked separately until only they are left out. A node that
  // cannot be reached is a different matter and still throws.
  const quoteChunk = async (before: RouteQuery[], queries: RouteQuery[]): Promise<bigint[]> => {
    try {
      return (await ask(before, queries)).slice(before.length);
    } catch (err) {
      if (!(err instanceof BaseError) || err.walk((e) => e instanceof HttpRequestError || e instanceof TimeoutError)) throw err;
      if (queries.length === 1) {
        if (/revert|out of gas|gas limit|gas required/i.test(`${err.message} ${err.details}`)) return [BigInt(0)];
        throw err;
      }
      const half = Math.ceil(queries.length / 2);
      return (await Promise.all([quoteChunk(before, queries.slice(0, half)), quoteChunk(before, queries.slice(half))])).flat();
    }
  };
  return async (queries, inOrder = 0) => {
    const before = queries.slice(0, inOrder);
    // Only routes already found to work are asked for in order, so that part is never halved.
    if (queries.length === inOrder) return inOrder === 0 ? [] : ask(before, []);
    const chunks: RouteQuery[][] = [];
    for (let i = inOrder; i < queries.length; i += QUERIES_PER_CALL) chunks.push(queries.slice(i, i + QUERIES_PER_CALL));
    const [sequence, ...rest] = await Promise.all([inOrder === 0 ? [] : ask(before, []), ...chunks.map((c) => quoteChunk(before, c))]);
    return [...sequence, ...rest.flat()];
  };
}
