import { getAddress, isAddress, zeroAddress } from 'viem';
import { z } from 'zod';

export const address = z.string().refine((v) => isAddress(v, { strict: false }), 'must be a 0x address');
export const account = address.refine((v) => v.toLowerCase() !== zeroAddress, 'must be a wallet address').transform((v) => getAddress(v.toLowerCase()));
export const amountRaw = z.string().regex(/^[1-9]\d{0,59}$/, 'must be a positive integer string in the smallest unit');
