import type { Hex } from 'viem';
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

/**
 * asset → price feed for BAG's test stocks and WETH: contracts/testnet/TestnetPoolPriceFeed.sol, deployed 2026-12-29 with
 * scripts/deploy-testnet-price-feeds.ts. They read the pools these tokens trade in, so rebalancing measures drift and
 * cost with them. They are not an independent price: automatic buying does not use them as its second check.
 */
export const TESTNET_PRICE_FEEDS: Record<BagChain, Record<string, Hex>> = {
  robinhood: {
    '0x7943e237c7f95da44e0301572d358911207852fa': '0xe0aaba4cd66169e23a949f54ebe426ed886bb91d', // WETH
    '0x2157f5f3a49d62aa217c92673708bdf29a6613fd': '0x52b1eb31119f6420e63127e523bfb00cd8f42dc2', // tAAPL
    '0xac87a854b883be86e5720ac3f7f0f872aa8aa731': '0x4435d387e1ed8027c96d699bba2fdfd3c65b93ca', // tNVDA
    '0xb36cfe4c33c151f189ff3533be78e27d37fd0bb7': '0x9427b03f9b85494d6b23a5247c2d241ca1dd8594', // tTSLA
  },
  base: {
    '0x4200000000000000000000000000000000000006': '0x12b8fc85da7b8bcce531103e32bd315f111ba17e', // WETH
    '0x33c6dff10b47b93aec2bc5ab5892394f2b8f7f1f': '0x317e277e10554f3ed01c1471982ba23b8958c54d', // tAAPL
    '0x96ca3c4b4fb6954ea53f342191742b238a3b3b38': '0xe0aaba4cd66169e23a949f54ebe426ed886bb91d', // tNVDA
    '0xeefeb126296975b693cbcbfaf0e9a29aa2b8ca9b': '0x52b1eb31119f6420e63127e523bfb00cd8f42dc2', // tTSLA
  },
  arbitrum: {
    '0x980b62da83eff3d4576c647993b0c1d7faf17c73': '0x12b8fc85da7b8bcce531103e32bd315f111ba17e', // WETH
    '0x2157f5f3a49d62aa217c92673708bdf29a6613fd': '0x317e277e10554f3ed01c1471982ba23b8958c54d', // tAAPL
    '0xac87a854b883be86e5720ac3f7f0f872aa8aa731': '0xe0aaba4cd66169e23a949f54ebe426ed886bb91d', // tNVDA
    '0xb36cfe4c33c151f189ff3533be78e27d37fd0bb7': '0x52b1eb31119f6420e63127e523bfb00cd8f42dc2', // tTSLA
  },
};
