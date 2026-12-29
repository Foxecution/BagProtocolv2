import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ContractFunctionExecutionError, ContractFunctionRevertedError, hashMessage, parseAbi } from 'viem';

type Answer = 'yes' | 'no' | 'reverts' | 'down';
let wallets: Record<string, Answer | undefined> = {};
const asked: unknown[] = [];
const abi = parseAbi(['function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)']);
vi.mock('@/lib/blockchain/rpc/clients', () => ({
  getChainPublicClient: (chain: string) => ({
    getCode: async () => (wallets[chain] ? '0x6000' : undefined),
    readContract: async ({ args }: { args: unknown[] }) => {
      asked.push(args[0]);
      const answer = wallets[chain];
      if (answer === 'reverts') throw new ContractFunctionExecutionError(new ContractFunctionRevertedError({ abi, functionName: 'isValidSignature' }), { abi, functionName: 'isValidSignature', args: args as never });
      if (answer === 'down') throw new Error('timeout');
      return answer === 'yes' ? '0x1626ba7e' : '0xffffffff';
    },
  }),
}));

import { contractWalletSigned } from '../contract-wallet';

const check = () => contractWalletSigned(`0x${'ab'.repeat(20)}`, 'hello', '0x1234');
beforeEach(() => {
  wallets = {};
  asked.length = 0;
});

describe('contract wallet sign-in (ERC-1271)', () => {
  it('asks the contract about the hash of the signed text', async () => {
    wallets = { base: 'yes' };
    expect(await check()).toBe(true);
    expect(asked).toEqual([hashMessage('hello')]);
  });

  it('refuses an address without code, a wrong answer and a revert', async () => {
    expect(await check()).toBe(false);
    for (const answer of ['no', 'reverts'] as const) {
      wallets = { base: answer };
      expect(await check()).toBe(false);
    }
  });

  it('refuses when another contract sits at the same address on another network and does not agree', async () => {
    wallets = { base: 'yes', robinhood: 'no' };
    expect(await check()).toBe(false);
    wallets = { base: 'yes', robinhood: 'yes' };
    expect(await check()).toBe(true);
  });

  it('does not take a silent network for a yes', async () => {
    wallets = { base: 'yes', arbitrum: 'down' };
    await expect(check()).rejects.toThrow('timeout');
  });
});
