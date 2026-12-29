# Octopus on Robinhood Chain, Base and Arbitrum

One payment, in ETH or the network's stablecoin, spread over several arms and taken back the same way. Test networks only. The page is `/dashboard/octopus`; Stellar has its own contract and panel (`stellar/contracts/strategy`).

## No contract
Everything is done by the user's own wallet with contracts that already exist: `BagComposer` for all trades in one swap, Aave's pool, and an ERC-4626 vault. BAG never holds the tokens, aTokens or vault shares. A wallet that can batch (EIP-5792, atomic) asks once and all of it happens or none. Any other wallet confirms step by step; whatever is done by then belongs to the user and is recorded.

## Arms
| Arm | Robinhood | Base | Arbitrum |
|---|---|---|---|
| Test stocks basket | yes | yes | yes |
| Aave | no market | WETH, when its cap has room | USDC |
| Test vault (interest is test money BAG adds) | USDG | USDC | USDC |

Published Bags are offered too when the site has its database. If Aave is full, the ready-made mixes give its share to the vault.

## Code
- `lib/strategy/catalog.ts`: arms and ready-made mixes.
- `lib/strategy/plan.ts`: amounts to wallet calls, both ways. A lending arm that needs a swap deposits the swap's guaranteed minimum; the rest stays in the wallet and counts as part of the position.
- `lib/strategy/ledger.ts`: what went in, came out and is held, from the events of pinned contracts only.
- `lib/strategy/reads.ts`: the wallet's real balances against the record. If tokens left the wallet, the profit is unknown, not a loss.
- `lib/strategy/client.ts`: sending, and the record in the browser's storage.

## Limits
- The list of positions lives in one browser. In another browser, lending is found again on chain ("Add"), but what was paid for it is not known. Basket tokens are simply in the wallet.
- Routes are quoted one by one, but run one after another. On thin pools the allowed slippage grows with the swap cost, up to 10%.
- A sale is not refused for its cost: the value on screen already is what a sale pays, and a sale of an arm or of everything more than 5% under it is stopped.
- Prices on test pools make no sense: a round trip can return a multiple of what went in.
- Not audited.

## Trying it
`npx tsx scripts/testnet-octopus.ts <robinhood|base|arbitrum>` runs on a local copy of the network, with `--live` on the network itself (needs `BAG_TESTNET_PRIVATE_KEY`). On 2026-12-29 the live run passed on all three: open every arm, take half back, close one arm, close the rest. The page itself was used in a browser with a stand-in wallet to open and close a position on each of the three.
