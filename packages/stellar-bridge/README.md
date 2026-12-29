# @bagprotocol/stellar-bridge

Moves native USDC between Stellar, Base and Arbitrum by calling Circle's CCTP contracts directly. No LI.FI, no API key.

    npx vitest run packages/stellar-bridge                  # offline
    npx tsx packages/stellar-bridge/scripts/testnet-proof.mjs   # free, testnet only

The second command burns 1 test USDC on Stellar and checks that Base Sepolia accepts the mint. It needs soroban-testnet.stellar.org, horizon-testnet.stellar.org, friendbot.stellar.org,
iris-api-sandbox.circle.com and sepolia.base.org. Behind a proxy, set NODE_USE_ENV_PROXY=1.

## Flow

1. `planBurn` checks the request. Transfers into Stellar always go through Circle's forwarder; any other setting locks the USDC for good.
   An optional `payload`, such as the order the money is for, travels inside the burn and can be read back from it.
2. `evmBurnCalls` or `stellarBurnOps` gives the unsigned approve and burn.
3. `fetchAttestation` returns Circle's signature once ready and checks that the message is our own burn. Store the burn hash: a transfer can be resumed from it at any time.
4. `evmMintCall` or `stellarMintOp` gives the unsigned mint, which anyone may send.

Amounts are in 6 decimals everywhere; `stellar.ts` converts to Stellar's 7.

## Proof, 2026-12-29 (testnet)

- Burn on Stellar: 8fe5bcf7f6085acb941baeee57cf74c0682080884d19744f63c24514de7cd834
- Circle signed it with fee 0, and Base Sepolia's contract accepted the mint in a read-only call. The mint was not sent.
- Base to Arbitrum with `scripts/base-to-arbitrum.mjs`: burn 0x0585d9c5b5fa5baf92571daaa8737467e4f1c6b92a597e978beee92702196df1, mint 0xa0c5285eef8287e58f05e022cc64b23d9ac36bbb80fcfde1162707fdcfce185d; 0.99987 of 1 USDC arrived.

## Not done

- Arbitrum to Stellar has not been tried with a real transfer. Base to Stellar and Base to Arbitrum have (2026-12-29).
- Buying the basket on arrival with no second signature needs a receiver contract on each destination.
- Robinhood Chain has no CCTP and uses USDG. Candidate route: CCTP to Arbitrum, swap USDC to USDG there, LayerZero to Robinhood Chain. Not built or quoted.
- Nothing in the app imports this package yet.
- Not audited. Testnet only.
