import { fileURLToPath } from 'node:url';
import { defineConfig } from 'hardhat/config';
import hardhatToolboxViem from '@nomicfoundation/hardhat-toolbox-viem';

// Minimal Hardhat 3 config for the Phase 4 protocol layer (BagFactory + Bag).
// Local-only for now — no network config beyond Hardhat's built-in in-memory
// chain. Real network RPC endpoints (base, arbitrum, ...) are read from env
// at deploy time via lib/blockchain/evm/config.ts, not hardcoded here; see
// that file for why.
export default defineConfig({
  plugins: [hardhatToolboxViem],
  solidity: {
    version: '0.8.24',
    // Sandbox note (Phase 19.X-A): the environment that wrote this file
    // has no network access to binaries.soliditylang.org, so Hardhat's
    // normal solc download fails (HHE905). Pointing at the `solc` npm
    // package's bundled WASM build lets `hardhat compile`/`hardhat test`
    // run fully offline. Safe to remove this `path` once run somewhere
    // with normal network access — Hardhat will just download 0.8.24
    // itself instead.
    // fileURLToPath, not URL.pathname: on Windows .pathname yields an invalid
    // "/C:/..." path and the compiler cannot be loaded.
    path: fileURLToPath(new URL('./node_modules/solc/soljson.js', import.meta.url)),
  },
  paths: {
    tests: {
      nodejs: 'contracts/test',
    },
  },
});
