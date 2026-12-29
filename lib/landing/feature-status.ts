// -----------------------------------------------------------------------------
// What the home page says about each feature on each test network. One place, so
// the page can never claim more here than there.
//
//   tested    a real transaction went through on that public test network
//   ready     built and deployed, but nobody has run it on that network yet
//   building  being worked on; not usable
//   none      cannot work there (the reason is in `note`)
//
// Change a cell only with evidence (a transaction, docs/STATUS.md, the deployment
// records); `evidence` says which. Last checked 2026-12-29.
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
    id: 'rebalance',
    name: 'Bring a basket back to its weights',
    states: { robinhood: 'tested', base: 'tested', arbitrum: 'tested', stellar: 'building' },
    evidence: 'scripts/testnet-composer.ts runs of 2026-12-29',
  },
  {
    id: 'cross-network',
    name: 'Pay from another network',
    states: { robinhood: 'building', base: 'tested', arbitrum: 'tested', stellar: 'tested' },
    note: 'Pays with USDC from Base or Arbitrum. Robinhood Chain has no Circle transfer, so it needs another way in.',
    evidence: 'docs/BAG_ARRIVAL.md (PR 180): Arbitrum to Stellar, Arbitrum to Base, Base to Arbitrum; PR 178: Base to Stellar',
  },
  {
    id: 'automatic',
    name: 'Buy automatically, by date or by price',
    states: { robinhood: 'ready', base: 'tested', arbitrum: 'ready', stellar: 'building' },
    evidence: 'docs/AUTOMATION.md (PR 181)',
  },
  {
    id: 'earn',
    name: 'Earn interest by lending',
    states: { robinhood: 'ready', base: 'ready', arbitrum: 'ready', stellar: 'tested' },
    note: 'Aave on Base and Arbitrum, Blend on Stellar, and a BAG test vault with test interest on Robinhood Chain.',
    evidence: 'lib/lending/aave-markets.ts, lib/config/yield-vaults.ts; stellar/DEPLOYMENT.md strategy',
  },
  {
    id: 'octopus',
    name: 'Octopus: many places, one signature',
    states: { robinhood: 'building', base: 'building', arbitrum: 'building', stellar: 'tested' },
    evidence: 'stellar/DEPLOYMENT.md: open and close, one signature each',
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
