// BAG's contracts on Stellar testnet (copied from stellar/app/public/deployment.json, which its deploy script writes).
// Null means not deployed: the Portfolio page then does not offer Stellar at all. The tokens are test money, like on every network BAG uses.

export interface StellarDeployment {
  rpcUrl: string;
  registry: string;
  composer: string;
  venue: string;
  /** Ledger the registry was created in: no purchase is older. */
  sinceLedger: number;
  /** The token purchases are paid in; counted as one dollar. */
  cash: string;
  tokens: { address: string; symbol: string; decimals: number }[];
}

/** Stellar's network id in the portfolio. */
export const STELLAR_NETWORK_ID = 'stellar-testnet';

export const STELLAR_TESTNET: StellarDeployment | null = {
  rpcUrl: 'https://soroban-testnet.stellar.org',
  registry: 'CA7GANC46P7YACWXKVK32JHUYR6V4HQ6Y2MDMLE7V6YOBAXG6F5P47M6',
  composer: 'CAMLJDJF3TQD6UPRDROREFWSX3CQVXHVC5PTPVHOZUMJEUSWMUJVRYWK',
  venue: 'CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD',
  sinceLedger: 6_497_397,
  cash: 'CD5T6ZVE4DQBRTDNHL5MVQN4LXMQIMQ2XJKU7K7OYD5IR2C3OBSPQQQU',
  tokens: [
    { address: 'CD5T6ZVE4DQBRTDNHL5MVQN4LXMQIMQ2XJKU7K7OYD5IR2C3OBSPQQQU', symbol: 'tUSD', decimals: 7 },
    { address: 'CCNOPEX6P6L2BI5QNXSLNOKIRRGCCUYOZDEIOAEFJ5IAARYOREX3T7SD', symbol: 'tAAPL', decimals: 7 },
    { address: 'CBJASZ6JUQMPRZIDGO7ZIC2QHQTWSFJS5YIY3DMIBTRISWGH64DVX3AP', symbol: 'tNVDA', decimals: 7 },
    { address: 'CBHDPGNCGNE5SGSW7DSGD45TZ7PUEWAUVH7JCREVZS3C7MBHVENP2OA4', symbol: 'tGOLD', decimals: 7 },
  ],
};

/** Where the user's Stellar address is kept: in this browser only. */
export const STELLAR_ADDRESS_KEY = 'bag-protocol:stellar-address';

/** Shape only; the server checks the checksum before using it. */
export const looksLikeStellarAddress = (v: string) => /^G[A-Z2-7]{55}$/.test(v);
