/**
 * Contract addresses come from Circle's documentation and its published
 * @circle-fin/bridge-kit package (read 2026-12-29).
 * A new CCTP chain is one entry here; nothing else changes.
 */
/** BAG runs on test networks only. */
export type Network = "testnet";

export interface EvmChain {
  kind: "evm";
  name: string;
  chainId: number;
  domain: number;
  usdc: string;
  tokenMessenger: string;
  messageTransmitter: string;
  /** Whether Circle offers Fast Transfer when this chain is the source. */
  fastSource: boolean;
}

export interface StellarChain {
  kind: "stellar";
  name: string;
  domain: number;
  passphrase: string;
  usdc: string;
  tokenMessenger: string;
  messageTransmitter: string;
  /** Every transfer into Stellar must be minted through this contract. */
  forwarder: string;
  fastSource: false;
}

export type Chain = EvmChain | StellarChain;
export interface Chains {
  stellar: StellarChain;
  base: EvmChain;
  arbitrum: EvmChain;
}

const EVM_TESTNET = {
  tokenMessenger: "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA",
  messageTransmitter: "0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275",
};

export const CHAINS: Record<Network, Chains> = {
  testnet: {
    stellar: {
      kind: "stellar", name: "Stellar Testnet", domain: 27, fastSource: false,
      passphrase: "Test SDF Network ; September 2015",
      usdc: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
      tokenMessenger: "CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP",
      messageTransmitter: "CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY",
      forwarder: "CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ",
    },
    base: { kind: "evm", name: "Base Sepolia", chainId: 84532, domain: 6, fastSource: true, usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", ...EVM_TESTNET },
    arbitrum: { kind: "evm", name: "Arbitrum Sepolia", chainId: 421614, domain: 3, fastSource: true, usdc: "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d", ...EVM_TESTNET },
  },
};
