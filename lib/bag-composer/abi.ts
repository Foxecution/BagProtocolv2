import type { Hex } from 'viem';

// BagComposer's and BagComposerQuoter's interfaces (contracts/composer/), limited to what the app calls.

export interface Hop {
  venue: number;
  nativeEth: boolean;
  tokenOut: Hex;
  fee: number;
  tickSpacing: number;
  hooks: Hex;
}

export const HOPS = {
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
} as const;

const LEG = [
  { name: 'tokenIn', type: 'address' },
  { name: 'amountIn', type: 'uint256' },
  { name: 'tokenOut', type: 'address' },
  { name: 'minOut', type: 'uint256' },
  HOPS,
] as const;

export const BAG_COMPOSER_ABI = [
  {
    type: 'function',
    name: 'swap',
    stateMutability: 'payable',
    inputs: [
      { name: 'legs', type: 'tuple[]', components: LEG },
      { name: 'deadline', type: 'uint256' },
    ],
    outputs: [{ name: 'amountsOut', type: 'uint256[]' }],
  },
  {
    type: 'function',
    name: 'rebalance',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'sells', type: 'tuple[]', components: LEG },
      { name: 'hub', type: 'address' },
      {
        name: 'shares',
        type: 'tuple[]',
        components: [{ name: 'bps', type: 'uint256' }, { name: 'tokenOut', type: 'address' }, { name: 'minOut', type: 'uint256' }, HOPS],
      },
      { name: 'deadline', type: 'uint256' },
    ],
    outputs: [{ name: 'amountsOut', type: 'uint256[]' }],
  },
  {
    type: 'function',
    name: 'sellAndSettle',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'legs', type: 'tuple[]', components: LEG },
      { name: 'settlement', type: 'address' },
      {
        name: 'a',
        type: 'tuple',
        components: [
          { name: 'redemptionId', type: 'bytes32' },
          { name: 'creator', type: 'address' },
          { name: 'rootCreator', type: 'address' },
          { name: 'contextHash', type: 'bytes32' },
          { name: 'consumedBasis', type: 'uint256' },
          { name: 'lossCarry', type: 'uint256' },
          { name: 'minUserProceeds', type: 'uint256' },
          { name: 'feeRateAndDeadline', type: 'uint256' },
          { name: 'r', type: 'bytes32' },
          { name: 'vs', type: 'bytes32' },
        ],
      },
      { name: 'deadline', type: 'uint256' },
    ],
    outputs: [{ name: 'userProceeds', type: 'uint256' }],
  },
] as const;

export const BAG_COMPOSER_QUOTER_ABI = [
  {
    type: 'constructor',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'weth', type: 'address' },
      { name: 'poolManager', type: 'address' },
      { name: 'factories', type: 'tuple[]', components: [{ name: 'factory', type: 'address' }, { name: 'byTickSpacing', type: 'bool' }] },
    ],
  },
  {
    type: 'function',
    name: 'quote',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'queries', type: 'tuple[]', components: [{ name: 'tokenIn', type: 'address' }, { name: 'amountIn', type: 'uint256' }, HOPS] }, { name: 'inOrder', type: 'uint256' }],
    outputs: [{ name: 'amounts', type: 'uint256[]' }],
  },
] as const;
