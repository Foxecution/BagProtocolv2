// BAG's contracts on Stellar testnet, from the file the deploy scripts write (stellar/app/public/deployment.json), so
// this site and the standalone Stellar app always use the same ones. Testnet tokens are worth nothing.

import deployment from '@/stellar/app/public/deployment.json';

export interface StellarToken {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
}

export interface StellarDeployment {
  rpcUrl: string;
  registry: string;
  composer: string;
  venue: string;
  /** The contract of automatic buying and rebalancing. Its purchases do not pass through the registry. */
  autopilot?: string;
  /** Ledger the registry was created in: no purchase is older. */
  sinceLedger: number;
  /** The token purchases are paid in; counted as one dollar. */
  cash: string;
  tokens: { address: string; symbol: string; decimals: number }[];
}

/** Every Stellar asset contract BAG uses has 7 decimals. */
export const STELLAR_DECIMALS = 7;

const tokens: StellarToken[] = deployment.tokens.map(({ address, symbol, name }) => ({ address, symbol, name, decimals: STELLAR_DECIMALS }));

/** The test dollar: what baskets are bought with and sold for. Its faucet is open to anyone. */
export const STELLAR_CASH: StellarToken = tokens[deployment.tokens.findIndex((t) => t.faucet)];

/** Lumens: what strategies are paid in, and what fees are paid in. */
export const STELLAR_NATIVE: StellarToken = { ...deployment.strategies.base, decimals: STELLAR_DECIMALS };

/** Stellar's network id in the portfolio. */
export const STELLAR_NETWORK_ID = 'stellar-testnet';

/** Null would mean not deployed: the site then offers no Stellar at all. */
export const STELLAR_TESTNET: StellarDeployment | null = {
  rpcUrl: deployment.rpcUrl,
  registry: deployment.registry,
  composer: deployment.composer,
  venue: deployment.venue.address,
  autopilot: deployment.autopilot.address,
  sinceLedger: 6_497_397,
  cash: STELLAR_CASH.address,
  tokens,
};

export const STELLAR = {
  rpcUrl: deployment.rpcUrl,
  networkPassphrase: deployment.networkPassphrase,
  registry: deployment.registry,
  composer: deployment.composer,
  arrival: deployment.arrival,
  venue: deployment.venue,
  strategies: deployment.strategies,
  /** Automatic buying and rebalancing; `keeper` is BAG's bot, which plans name when they are signed. */
  autopilot: deployment.autopilot,
  tokens,
} as const;

export const STELLAR_EXPLORER = 'https://stellar.expert/explorer/testnet';

/** Where the user's Stellar address is kept: in this browser only. */
export const STELLAR_ADDRESS_KEY = 'bag-protocol:stellar-address';
/** Fired on `window` after the saved address changed. */
export const STELLAR_ADDRESS_EVENT = 'bag:stellar-address';

/** Shape only; the server checks the checksum before using it. */
export const looksLikeStellarAddress = (v: string) => /^G[A-Z2-7]{55}$/.test(v);

/** Baskets on Stellar have a number on chain; in this site's URLs they are "stellar-3". */
export const stellarBagId = (id: number) => `stellar-${id}`;
export function parseStellarBagId(id: string): number | null {
  const match = /^stellar-(\d{1,9})$/.exec(id);
  return match ? Number(match[1]) : null;
}

export function stellarSymbol(address: string): string {
  const token = [...tokens, STELLAR_NATIVE].find((t) => t.address === address);
  return token?.symbol ?? `${address.slice(0, 4)}…${address.slice(-4)}`;
}
