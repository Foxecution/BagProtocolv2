import { AbiDecodingDataSizeTooSmallError, AbiDecodingZeroDataError, BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, hashMessage, parseAbi, type Hex } from 'viem';
import { BAG_CHAINS, type BagChain } from '@/lib/config/chains';
import { getChainPublicClient } from '@/lib/blockchain/rpc/clients';

const ERC1271 = parseAbi(['function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)']);
const VALID = '0x1626ba7e';

/** The contract itself said no, as opposed to a network that did not answer. */
const refused = (e: unknown) =>
  e instanceof BaseError &&
  !!e.walk((x) => x instanceof ContractFunctionRevertedError || x instanceof ContractFunctionZeroDataError || x instanceof AbiDecodingZeroDataError || x instanceof AbiDecodingDataSizeTooSmallError);

/**
 * Whether the contract wallet at `address` accepts this signature (ERC-1271).
 *
 * A contract's address can hold different code, with another owner, on another network. A BAG session covers every
 * network, so EVERY network where the address has code must accept the signature, not just one of them. A wallet that
 * is not deployed on any of BAG's networks cannot be asked and is refused. Throws when a network cannot be read.
 */
export async function contractWalletSigned(address: Hex, message: string, signature: Hex): Promise<boolean> {
  const hash = hashMessage(message);
  const answers = await Promise.all(
    (Object.keys(BAG_CHAINS) as BagChain[]).map(async (chain) => {
      const client = getChainPublicClient(chain);
      const code = await client.getCode({ address });
      if (!code || code === '0x') return null;
      try {
        return (await client.readContract({ address, abi: ERC1271, functionName: 'isValidSignature', args: [hash, signature] })) === VALID;
      } catch (e) {
        if (refused(e)) return false;
        throw e;
      }
    })
  );
  const asked = answers.filter((a) => a !== null);
  return asked.length > 0 && asked.every(Boolean);
}
