import type { BagChain } from './chains';

// Test stocks BAG deployed with scripts/testnet-composer.ts. Worthless, 18 decimals, each trading against WETH in one
// small Uniswap v3 pool. scripts/seed-input-assets.ts registers them so test Bags can hold them.
const NAMES = { tAAPL: 'Test Apple', tNVDA: 'Test Nvidia', tTSLA: 'Test Tesla' } as const;
type Stock = keyof typeof NAMES;

const ADDRESSES: Record<BagChain, Record<Stock, `0x${string}`>> = {
  robinhood: { tAAPL: '0x2157f5F3A49D62Aa217C92673708bdF29A6613Fd', tNVDA: '0xAC87A854b883Be86E5720Ac3f7f0f872AA8Aa731', tTSLA: '0xB36CFe4C33c151F189FF3533Be78E27d37FD0BB7' },
  base: { tAAPL: '0x33c6Dff10b47B93aeC2Bc5AB5892394f2b8f7f1f', tNVDA: '0x96ca3C4B4fB6954EA53F342191742b238a3b3B38', tTSLA: '0xeEFEb126296975B693cBcbfAF0E9A29aa2B8CA9b' },
  arbitrum: { tAAPL: '0x2157f5F3A49D62Aa217C92673708bdF29A6613Fd', tNVDA: '0xAC87A854b883Be86E5720Ac3f7f0f872AA8Aa731', tTSLA: '0xB36CFe4C33c151F189FF3533Be78E27d37FD0BB7' },
};

export const TEST_STOCKS = (Object.keys(ADDRESSES) as BagChain[]).flatMap((chain) =>
  (Object.keys(NAMES) as Stock[]).map((symbol) => ({ chain, address: ADDRESSES[chain][symbol], symbol, name: NAMES[symbol], decimals: 18 }))
);
