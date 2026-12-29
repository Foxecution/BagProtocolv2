// -----------------------------------------------------------------------------
// What the home page says about each feature on each test network. One place, so
// the page can never claim more here than there.
//
//   tested    a real transaction went through on that public test network (test keys, not a wallet extension)
//   ready     built and deployed, but nobody has run it on that network yet
//   building  being worked on; not usable
//   none      cannot work there (the reason is in `note`)
//
// Change a cell only with evidence (a transaction, docs/STATUS.md, the deployment
// records); `evidence` says which. Last checked 2026-12-29, 13:45 UTC.
// -----------------------------------------------------------------------------

export type FeatureState = 'tested' | 'ready' | 'building' | 'none';

export const LANDING_NETWORKS = [
  { id: 'robinhood', name: 'Robinhood Chain', testnet: 'Robinhood Chain Testnet', color: '#3CD458' },
  { id: 'base', name: 'Base', testnet: 'Base Sepolia', color: '#3B7BFF' },
  { id: 'arbitrum', name: 'Arbitrum', testnet: 'Arbitrum Sepolia', color: '#28A0F0' },
  { id: 'stellar', name: 'Stellar', testnet: 'Stellar Testnet', color: '#F2C94C' },
] as const;

export type LandingNetwork = (typeof LANDING_NETWORKS)[number]['id'];

export interface FeatureStatus {
  id: string;
  name: string;
  states: Record<LandingNetwork, FeatureState>;
  note?: string;
  evidence: string;
}

export const FEATURES: FeatureStatus[] = [
  {
    id: 'basket',
    name: 'Buy a basket in one transaction',
    states: { robinhood: 'tested', base: 'tested', arbitrum: 'tested', stellar: 'tested' },
    evidence: 'scripts/testnet-composer.ts runs of 2026-12-29; stellar/DEPLOYMENT.md buy_bag',
  },
  {
    id: 'swap',
    name: 'Swap tokens at the best route',
    states: { robinhood: 'tested', base: 'tested', arbitrum: 'tested', stellar: 'tested' },
    evidence: 'PR 184 and PR 185: the Swap page, run with real transactions on each network',
  },
  {
    id: 'rebalance',
    name: 'Bring a basket back to its weights',
    states: { robinhood: 'tested', base: 'tested', arbitrum: 'tested', stellar: 'tested' },
    evidence: 'docs/AUTOMATION.md (PR 181); stellar/DEPLOYMENT.md autopilot (PR 199)',
  },
  {
    id: 'cross-network',
    name: 'Pay from another network',
    states: { robinhood: 'building', base: 'tested', arbitrum: 'tested', stellar: 'tested' },
    note: 'BAG compares Circle, Across and LayerZero and offers the cheapest route. Robinhood Chain worked in tests, but moving money there costs too much on the test networks, so the app leaves it out.',
    evidence: 'docs/BAG_ARRIVAL.md (PR 180, PR 187, PR 200, PR 204)',
  },
  {
    id: 'automatic',
    name: 'Buy automatically, by date or by price',
    states: { robinhood: 'tested', base: 'tested', arbitrum: 'tested', stellar: 'tested' },
    note: 'Runs only after the site’s bot is switched on. On Stellar, automatic buying and rebalancing have no screen yet.',
    evidence: 'docs/AUTOMATION.md (PR 181); stellar/DEPLOYMENT.md autopilot (PR 199)',
  },
  {
    id: 'earn',
    name: 'Earn interest by lending',
    states: { robinhood: 'tested', base: 'tested', arbitrum: 'tested', stellar: 'tested' },
    note: 'A BAG test vault with test interest on Robinhood Chain, Base and Arbitrum, Aave on Base and Arbitrum, and Blend on Stellar. Aave on Base has little room left at the moment.',
    evidence: 'docs/OCTOPUS.md live runs (PR 186); stellar/DEPLOYMENT.md strategy',
  },
  {
    id: 'octopus',
    name: 'Octopus: many places at once',
    states: { robinhood: 'tested', base: 'tested', arbitrum: 'tested', stellar: 'tested' },
    note: 'It can also spread one payment across networks, with confirmations on each network it uses. The number is shown before you start.',
    evidence: 'docs/OCTOPUS.md (PR 186, PR 193); stellar/DEPLOYMENT.md strategy',
  },
  {
    id: 'creator-fee',
    name: 'Creators earn a share of the profit',
    states: { robinhood: 'tested', base: 'tested', arbitrum: 'tested', stellar: 'none' },
    note: 'The creator’s share is paid when a holder sells at a profit. Baskets on Stellar have no creator fee.',
    evidence: 'docs/STATUS.md, creator fee sales of 2026-12-29',
  },
];

export const STATE_LABEL: Record<FeatureState, string> = {
  tested: 'Tested',
  ready: 'Ready, not tried yet',
  building: 'In progress',
  none: 'Not available',
};

export function networksIn(featureId: string, state: FeatureState): string[] {
  const feature = FEATURES.find((f) => f.id === featureId);
  if (!feature) return [];
  return LANDING_NETWORKS.filter((n) => feature.states[n.id] === state).map((n) => n.name);
}
