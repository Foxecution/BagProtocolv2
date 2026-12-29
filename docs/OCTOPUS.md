# Octopus

The first part is about one network at a time (Robinhood Chain, Base, Arbitrum); the last one about [strategies across networks](#across-networks).

One payment, in ETH or the network's stablecoin, spread over several arms and taken back the same way. Test networks only. The page is `/dashboard/octopus`; Stellar has its own contract and panel (`stellar/contracts/strategy`).

## No custody
Opening goes through `BagSteps` (`docs/STEPS.md`), which buys, swaps and deposits in one transaction and hands everything to the user: one confirmation with ETH, two with a stablecoin (`lib/strategy/once.ts`). Arms that lend two different tokens besides the payment do not fit, and are opened like positions are closed: by the user's own wallet calling `BagComposer`, Aave's pool and the vault. BAG never holds the tokens, aTokens or vault shares. For those calls, a wallet that can batch (EIP-5792, atomic) asks once and all of it happens or none. Any other wallet confirms step by step; whatever is done by then belongs to the user and is recorded.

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
- Taking money back is one confirmation per step in a wallet that cannot batch. A contract for it would save almost nothing: it needs an approval for every aToken, vault share and stock it pulls, about as many confirmations as today. A wallet that batches confirms once.
- A sale is not refused for its cost: the value on screen already is what a sale pays, and a sale of an arm or of everything more than 5% under it is stopped.
- Prices on test pools make no sense: a round trip can return a multiple of what went in.
- Not audited.

## Trying it
`npx tsx scripts/testnet-octopus.ts <robinhood|base|arbitrum>` runs on a local copy of the network, with `--live` on the network itself (needs `BAG_TESTNET_PRIVATE_KEY`). On 2026-12-29 the live run passed on all three: open every arm, take half back, close one arm, close the rest. The page itself was used in a browser with a stand-in wallet to open and close a position on each of the three.

## Across networks
Pay on one of the four networks, invest on up to four, and have the money come back to the one you choose. The switch is at the top of the page.

- **One record per branch.** `lib/strategy/journey.ts` says where a branch's money is: in a wallet, on its way, or in a position. The next step follows from that and from what the user wants, so a branch can be continued or turned around at any point, also after closing the page.
- **Every step is stored before the next one.** A transfer is stored as soon as its hash is known. `lib/strategy/journey-runner.ts` does the sending, and only one tab at a time may work on a strategy.
- **Transfers** go over the cheapest bridge that `lib/bridge-router` finds, to the user's own address. If the bridge carries another asset than was paid, the swap is a step of its own.
- **Stellar** strategies take XLM and bridges carry USDC, so there is a swap on arrival and one before leaving (`lib/strategy/stellar-branch.ts`). The Stellar account needs a USDC trustline. A strategy there has one position per wallet, so a branch remembers the units it added and takes back only those.
- **Costs come first.** The page shows each branch's transfer cost, time and the number of confirmations. A branch that loses 10% or more on the way is left out unless the user includes it. If a cost turns out higher than agreed, the branch stops before anything is signed.

Limits: the record lives in one browser, though the money is always in the user's own wallet or position. Each network needs a little ETH for fees. Paying from Stellar takes USDC only. Robinhood Chain is reached over LayerZero with a loss of 27% or more on test networks, so it is normally left out. A wallet that cannot batch confirms each step; the page says how many.

Tried on 2026-12-29 through the page with stand-in wallets and real test network transactions: 0.001 ETH on Base went to Base, Arbitrum and Stellar in about 45 seconds. The Stellar branch stopped because its swap cost too much, was continued after a reload, and then everything came back to Base (Arbitrum over Across, Stellar over CCTP). A second one was closed while the money was on its way and continued in a new browser window. Paying 0.001 ETH on Robinhood Chain went to Robinhood Chain and Base over LayerZero, and came back through Arbitrum in two transfers. Opening in one transaction was then tried on all three EVM networks and taken back on Base and Arbitrum: paying on Base for Base and Arbitrum took 7 confirmations instead of 15. Paying on Arbitrum reached Arbitrum, Base and Stellar in 34 seconds; paying on Stellar reached all four networks in 90. No real wallet extension was used.

Batching was tried on all three EVM networks with the contract MetaMask uses for it (`EIP7702StatelessDeleGator`), behind a stand-in wallet: taking everything back on a network was one confirmation. Transfers between networks are never batched, because a batch's hash is known only after it is confirmed, and a page closed before that would lose track of the money.
