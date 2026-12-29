import { BagRouterProvider, BagRouterProviderConfig } from './providers/bag-router-provider';
import { ComposerProvider, ComposerProviderConfig } from './providers/composer-provider';
import { BagExecutionProvider } from './providers/types';

// -----------------------------------------------------------------------------
// The one place the provider order is declared: the BAG Router where it is
// configured and can serve the purchase, then BAG's composer. compiler.ts tries
// them in this order and has no opinion of its own.
// -----------------------------------------------------------------------------

export interface DefaultProvidersConfig {
  /** Omitted on a chain without a deployed BagComposer: it is then never tried. */
  composer?: ComposerProviderConfig;
  /** contracts/BagExecutionRouter.sol. Omitted unless its address, a leg builder and a plan signer are all configured. */
  bagRouter?: BagRouterProviderConfig;
}

export function buildDefaultProviders(config: DefaultProvidersConfig = {}): BagExecutionProvider[] {
  return [
    ...(config.bagRouter ? [new BagRouterProvider(config.bagRouter)] : []),
    ...(config.composer ? [new ComposerProvider(config.composer)] : []),
  ];
}
