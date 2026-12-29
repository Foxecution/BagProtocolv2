import { encodeAbiParameters, type Hex } from 'viem';
import { findRoutes, type RouteSearch } from '../bag-composer/router';
import { KeeperRpcError, type RouteFinder } from './keeper/chain';

/** One pool a route goes through, as BagComposer names it (contracts/composer/BagSwapVenues.sol). */
export interface ComposerHop {
  venue: number;
  nativeEth: boolean;
  tokenOut: Hex;
  fee: number;
  tickSpacing: number;
  hooks: Hex;
}

/** A share of one leg and its pools: BagComposerDcaAdapter.Part. */
export interface ComposerPart {
  amountIn: bigint;
  hops: ComposerHop[];
}

export const BAG_COMPOSER_ROUTE = [
  {
    type: 'tuple[]',
    components: [
      { name: 'amountIn', type: 'uint256' },
      {
        name: 'hops',
        type: 'tuple[]',
        components: [
          { name: 'venue', type: 'uint8' },
          { name: 'nativeEth', type: 'bool' },
          { name: 'tokenOut', type: 'address' },
          { name: 'fee', type: 'uint24' },
          { name: 'tickSpacing', type: 'int24' },
          { name: 'hooks', type: 'address' },
        ],
      },
    ],
  },
] as const;

/** BagComposerDcaAdapter's `routeData`. */
export const composerRouteData = (parts: readonly ComposerPart[]): Hex => encodeAbiParameters(BAG_COMPOSER_ROUTE, [parts]);

/** The app's own route search (lib/bag-composer), for an executor whose adapter is BagComposerDcaAdapter. */
export function composerRouteFinder(search: RouteSearch): RouteFinder {
  return async (tokenIn, tokenOut, amountIn) => {
    let plan;
    try {
      [plan] = await findRoutes(search, [{ tokenIn, tokenOut, amountIn }]);
    } catch {
      throw new KeeperRpcError('route search');
    }
    return plan ? { routeData: composerRouteData(plan.parts), amountOut: plan.amountOut } : null;
  };
}
