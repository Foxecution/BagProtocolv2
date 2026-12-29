---
description: What the common messages mean, and what to do.
---
# Troubleshooting

## Buying and selling

| You see | What to do |
|---|---|
| "Price moved beyond the allowed slippage" | Nothing was traded. Ask for a new quote and try again |
| "This quote expired" | Start again. A quote is only good for a short time |
| "No route available" | Nobody trades one of the assets right now. Try a smaller amount or later |
| The price impact is too high | The test pool is small. Use a smaller amount |
| "Insufficient balance" | You also need a little ETH or XLM for the network fee |
| "Partially sold" | Some assets were sold one by one and some failed. The rest is still in your wallet. Sell again |

## Money between networks

**The page closed while money was on its way.** Open **Swap, Move money** in the same browser. The transfer is listed there. Press continue.

**The money arrived, but the basket was not bought.** The price probably moved. Choose **Try again** or **Take the money back**.

**I use another browser now.** Transfers and Octopus positions are remembered in the browser you started with. The money is still at your own address or in your own position.

**Everything loses 10% or more.** This is normal for Robinhood Chain. Between the other networks, try a larger amount, since network fees weigh more on small ones.

## Automatic plans

| You see | Meaning |
|---|---|
| "Waiting: a rebalance would cost more than it is worth" | The plan works. It waits until the correction is worth its cost |
| "Waiting: the price is outside your limit" | An asset is dearer than you allowed |
| "Waiting: not enough balance or approval in your wallet" | Add money, or approve again |
| "Paused: your wallet holds more of these tokens than this position" | Stop the plan and set it up again |
| "Waiting: BAG's bot is out of gas" | The site's owner has to top up the bot. You can run it yourself |

**A stopped plan is still in my portfolio.** The permission you signed or a token approval is still open on the network. Choose **Manage** on the plan and confirm what is left.

## Lending

**"Aave takes no new deposits".** That test market is full. Use another asset or the test vault.

**I can only withdraw a part.** The rest is lent out. It becomes free as borrowers repay.

## Wallet

**The wallet asks several times.** It cannot combine steps, so each approval and trade is confirmed by itself. MetaMask can often combine them.

**Nothing happens on Stellar.** Check that Varial is set to Testnet, and that the account has some test XLM.

Still stuck? [Open an issue](https://github.com/Foxecution/BagProtocolv2/issues) with the network and the transaction link. Never share your recovery phrase.
