import type { BagChain } from '@/lib/config/chains';
import type { ExecutorConfig } from './config';

// -----------------------------------------------------------------------------
// The automation contracts on the test networks, deployed 2026-12-29 with
// scripts/deploy-automation.ts for BAG's BagFactory, StrategyRegistry and
// BagComposer there. The same addresses on every network; the code hashes differ
// because the constructor's values are part of the code. An address and hash in
// the environment replace these (./config.ts).
// -----------------------------------------------------------------------------

const DCA = '0xa9afae84efd7198836bcb8d67d01b39f4ba5e9dd';
const REBALANCE = '0xe01b88fc694aef5ef307cff349056b203d2b49ae';

export const AUTOMATION_DEPLOYMENTS: Record<BagChain, { DCA: ExecutorConfig; REBALANCE: ExecutorConfig }> = {
  robinhood: {
    DCA: { address: DCA, codeHash: '0xa085a9520f281e5f49a2d74c05063b7af35ebca01ecbe324486d9a9148fb497e' },
    REBALANCE: { address: REBALANCE, codeHash: '0xba4422846b03f565aea492c59b8ef631155984ebacf6b905b8aec5fa4f6149c4' },
  },
  base: {
    DCA: { address: DCA, codeHash: '0xa83a8b5ccaa7efef81bae10da91b863cab464637c24e6d12090ddafd43a0f926' },
    REBALANCE: { address: REBALANCE, codeHash: '0x13c5ed9e4ef6cf2acc91920fe8afcc4ef309039c963dfa6412852da87ea605de' },
  },
  arbitrum: {
    DCA: { address: DCA, codeHash: '0x274fad22fe22e3b748ea211e51960364909c27e4ee5aca1ec8d3bf013949a6c9' },
    REBALANCE: { address: REBALANCE, codeHash: '0x2f51226d131343f0cc55dbcb410cc7a5967fc5ed453c71341ad7a8c130e1d1f4' },
  },
};
