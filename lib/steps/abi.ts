import { parseAbi } from 'viem';
import { HOPS } from '../bag-composer/abi';

// contracts/steps/BagSteps.sol, limited to what the app calls.

export const KIND = { SWAP: 0, BUY: 1, LEND: 2, VAULT: 3 } as const;

export const BAG_STEPS_ABI = [
  {
    type: 'function',
    name: 'run',
    stateMutability: 'payable',
    inputs: [
      { name: 'tokenIn', type: 'address' },
      { name: 'amountIn', type: 'uint256' },
      {
        name: 'steps',
        type: 'tuple[]',
        components: [
          { name: 'kind', type: 'uint8' },
          { name: 'bps', type: 'uint256' },
          { name: 'vault', type: 'address' },
          { name: 'minShares', type: 'uint256' },
          {
            name: 'trades',
            type: 'tuple[]',
            components: [{ name: 'weight', type: 'uint256' }, { name: 'tokenOut', type: 'address' }, { name: 'minOut', type: 'uint256' }, HOPS],
          },
        ],
      },
      { name: 'nativeOut', type: 'bool' },
      { name: 'deadline', type: 'uint256' },
    ],
    outputs: [{ name: 'left', type: 'uint256' }],
  },
  ...parseAbi([
    'event Bought(address indexed user, address indexed token, uint256 amount)',
    'event Deposited(address indexed user, address indexed place, address indexed token, uint256 amount)',
    'event Returned(address indexed user, address indexed token, uint256 amount)',
    'error Error(string reason)',
    'error SupplyCapExceeded()',
    'error Expired()',
    'error ZeroAmount()',
    'error BadStep(uint256 index)',
    'error TooFewShares(uint256 received, uint256 minimum)',
    'error InsufficientOutput(address token, uint256 received, uint256 minimum)',
  ]),
] as const;
