import { decodeFunctionResult, encodeDeployData, encodeFunctionData, zeroAddress, type Hex, type PublicClient } from 'viem';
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

/** Amount out per query; 0 when the route does not exist or cannot take the whole input. */
export type QuoteRoutes = (queries: RouteQuery[]) => Promise<bigint[]>;

/** About 0.15M gas per pool tried: well inside the 50M a node allows one eth_call. */
export const QUERIES_PER_CALL = 60;

export function constructorArgs(venues: ComposerVenues) {
  return [venues.weth, venues.poolManager ?? zeroAddress, venues.factories.map(({ factory, byTickSpacing }) => ({ factory, byTickSpacing }))] as const;
}

export function createRouteQuoter(client: Pick<PublicClient, 'call'>, venues: ComposerVenues): QuoteRoutes {
  const code = encodeDeployData({ abi: BAG_COMPOSER_QUOTER_ABI, bytecode: BAG_COMPOSER_QUOTER_BYTECODE, args: constructorArgs(venues) });
  const quoteChunk = async (queries: RouteQuery[]): Promise<bigint[]> => {
    const { data } = await client.call({ code, data: encodeFunctionData({ abi: BAG_COMPOSER_QUOTER_ABI, functionName: 'quote', args: [queries] }) });
    if (!data || data === '0x') throw new Error('The network node returned no quote.');
    const amounts = decodeFunctionResult({ abi: BAG_COMPOSER_QUOTER_ABI, functionName: 'quote', data });
    if (amounts.length !== queries.length) throw new Error('The network node returned an incomplete quote.');
    return [...amounts];
  };
  return async (queries) => {
    const chunks: RouteQuery[][] = [];
    for (let i = 0; i < queries.length; i += QUERIES_PER_CALL) chunks.push(queries.slice(i, i + QUERIES_PER_CALL));
    return (await Promise.all(chunks.map(quoteChunk))).flat();
  };
}
