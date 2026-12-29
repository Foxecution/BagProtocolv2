// -----------------------------------------------------------------------------
// What the Portfolio page shows, for every network at once. Chain-neutral: a
// network is an id and a name, never an EVM chain id, so a source for a
// non-EVM network (Stellar) returns the same shapes.
//
// Every amount is a decimal string in USD. `null` always means "not known right
// now" and is shown as "—"; it is never zero and never a guess.
//
// A testnet network's tokens are worth nothing. Its positions carry
// `testnet: true`, are listed separately and never enter a total.
// -----------------------------------------------------------------------------

export interface PortfolioNetwork {
  id: string;
  name: string;
  testnet: boolean;
  /** ERROR: nothing could be read from this network, so an empty list below does not mean an empty wallet. */
  status: 'OK' | 'ERROR';
  /** Something the user should know about this network's numbers, in one sentence. */
  note?: string;
}

export interface PortfolioAsset {
  network: string;
  address: string;
  symbol: string | null;
  /** Units tracked for this basket, as a decimal string. */
  quantity: string;
  price: string | null;
  /** Tracked quantity × price. */
  exposure: string | null;
  /** The wallet's balance attributed to this basket × price. */
  value: string | null;
  costBasis: string | null;
  state: 'IN_SYNC' | 'DRIFT' | 'UNREADABLE';
}

export interface PortfolioPosition {
  /** Unique across networks. */
  id: string;
  name: string;
  symbol: string | null;
  /** The basket's page in this app; null when it has none here. */
  href: string | null;
  /** Networks its assets are on: one, except for baskets that predate one-network baskets. */
  networks: string[];
  testnet: boolean;
  /** Fully sold: nothing is held, only the realized result remains. */
  closed: boolean;
  assets: PortfolioAsset[];
  exposure: string | null;
  value: string | null;
  costBasis: string | null;
  /** After performance fees. */
  realizedPnl: string | null;
  /** Interest its assets earned in Aave, withdrawn part included; not part of `value`. "0" when never deposited. */
  interest: string | null;
}

/** Idle money earning interest in the user's own wallet (lending vault shares). */
export interface PortfolioYield {
  id: string;
  network: string;
  testnet: boolean;
  name: string;
  assetSymbol: string;
  value: string | null;
  /** Interest earned so far; null when the deposits are not on record. */
  earned: string | null;
}

/** What one source (EVM chains, Stellar, lending vaults) contributes. */
export interface PortfolioPart {
  networks: PortfolioNetwork[];
  positions: PortfolioPosition[];
  yields: PortfolioYield[];
}

/** A sum over the items whose number is known. `complete` is false when some were not. */
export interface PartialSum {
  amount: string;
  complete: boolean;
}

export interface PortfolioTotals {
  /** Baskets plus idle money earning interest. */
  value: PartialSum;
  costBasis: PartialSum;
  unrealizedPnl: PartialSum;
  realizedPnl: PartialSum;
  yieldEarned: PartialSum;
  /** unrealized + realized + interest (yieldEarned: vaults and Aave). */
  totalPnl: PartialSum;
  /** Unrealized P&L ÷ cost basis, in basis points, over the baskets where both are known; null when there are none. */
  returnBps: number | null;
}

export interface PortfolioNetworkSummary extends PortfolioNetwork {
  openPositions: number;
  totals: PortfolioTotals;
}

export interface PortfolioOverview {
  asOf: string;
  networks: PortfolioNetworkSummary[];
  positions: PortfolioPosition[];
  yields: PortfolioYield[];
  /** Real networks only. */
  totals: PortfolioTotals;
}
