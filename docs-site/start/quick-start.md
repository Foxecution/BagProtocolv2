---
description: Buy your first basket with free test money.
---
# Quick start

There are two ways to try BAG. Both use free test money.

| | Stellar app | Full app |
|---|---|---|
| Where | [Open it in your browser](https://foxecution.github.io/BagProtocolv2/) | Run it on your computer |
| Networks | Stellar Testnet | All four |
| You need | A Stellar wallet | Node.js 24 and a free Supabase project |

The full app has no public address at the moment.

## Try it on Stellar

1. **Install a wallet.** The app works with Varial, the browser wallet that was called Freighter. Stellar explains [how to install it and switch to Testnet](https://developers.stellar.org/docs/build/guides/freighter/connect-testnet).
2. **Get test XLM** for the network fees. Open `https://friendbot.stellar.org/?addr=YOUR_ADDRESS` with your own address, which starts with G.
3. **[Open the app](https://foxecution.github.io/BagProtocolv2/)** and connect your wallet.
4. **Press "Get 1,000 tUSD".** This is the test dollar that baskets are paid with.
5. **Pick a basket, enter an amount and confirm.** You see the least you will receive before you sign. One signature buys every asset.

The assets are now in your wallet. You can also pick a **strategy**, which is paid in test XLM and spreads one payment over baskets and lending. See [Octopus](/products/octopus).

## Try the full app

1. **Run it** by following [Run it yourself](/developers/run-locally).
2. **Connect a wallet.** The app works best with MetaMask. It asks to add the test network, then to sign a message. Signing in is free.
3. **Get test money.** You need a little test ETH on the network you use, and USDC from [Circle's faucet](https://faucet.circle.com) for Base and Arbitrum.
4. **Open Invest**, pick a basket and press buy. Check the cost, then confirm in your wallet.
5. **Open Portfolio** to see what you hold. To go back, open the basket and choose **Sell**.

## Before you sign, look at three things

- **You receive at least.** If the result would be lower, the transaction fails and you keep your money, minus the network fee.
- **Price impact.** How much your own trade moves the price. Test pools are small, so large amounts are expensive.
- **The network.** Your wallet names it. It must be a test network.
