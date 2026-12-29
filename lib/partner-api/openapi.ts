import { MAX_ACCEPTABLE_PRICE_IMPACT_BPS } from '@/types/purchase-intent';
import { BAG_CHAINS } from '@/lib/config/chains';
import { DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT } from './baskets';
import { API_ERROR_STATUS, API_ORDER_STATUSES } from './types';

// OpenAPI 3.1 description of /api/v1. The tests check real answers against these schemas.

const str = { type: 'string' } as const;
const int = { type: 'integer' } as const;
const bool = { type: 'boolean' } as const;
const address = { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' } as const;
const raw = { type: 'string', pattern: '^[0-9]+$', description: "Integer in the token's smallest unit." } as const;
const time = { type: 'string', format: 'date-time' } as const;
const orNull = (schema: { type: string; [k: string]: unknown }) => ({ ...schema, type: [schema.type, 'null'] });
const list = (items: object) => ({ type: 'array', items });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const nullableRef = (name: string) => ({ anyOf: [ref(name), { type: 'null' }] });
/** Every property is always present unless named in `optional`. */
const obj = (properties: Record<string, object>, optional: string[] = []) => ({
  type: 'object',
  properties,
  required: Object.keys(properties).filter((k) => !optional.includes(k)),
  additionalProperties: false,
});

const chains = { type: 'string', enum: Object.keys(BAG_CHAINS) };
const acceptedImpact = { type: 'integer', minimum: 0, maximum: MAX_ACCEPTABLE_PRICE_IMPACT_BPS, description: 'Send only after the user saw and accepted the impact reported by PRICE_IMPACT_TOO_HIGH.' };
const purchase = { basketId: str, version: int, chain: chains, chainId: int, payToken: ref('Token'), amountRaw: raw, spendRaw: raw, legs: list(ref('BuyLeg')), adjustment: nullableRef('Adjustment') };
const signable = { approvals: list(ref('Approval')), transaction: ref('Transaction'), orderId: str, expiresAt: time };

const answer = (name: string, description: string) => ({ description, content: { 'application/json': { schema: ref(name) } } });
const failure = { description: 'Refused. See error.code.', content: { 'application/json': { schema: ref('Error') } } };
const id = { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } };
const signedIn = { security: [{ wallet: [] }, { wallet: [], apiKey: [] }] };
const post = (operationId: string, summary: string, body: string, result: string, extra: object = {}) => ({
  post: { operationId, summary, requestBody: { required: true, content: { 'application/json': { schema: ref(body) } } }, responses: { '200': answer(result, summary), default: failure }, ...extra },
});

export const partnerApiOpenApi = {
  openapi: '3.1.0',
  info: {
    title: 'BAG partner API',
    version: '1.0.0',
    description: 'Offer BAG baskets in your own wallet or app. BAG returns unsigned transactions; your user signs and sends them. BAG never holds keys or funds.',
  },
  servers: [{ url: '/api/v1' }],
  security: [{}, { apiKey: [] }],
  paths: {
    '/baskets': {
      get: {
        operationId: 'listBaskets',
        summary: 'Public baskets, newest first',
        parameters: [
          { name: 'chain', in: 'query', schema: chains },
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: MAX_LIST_LIMIT, default: DEFAULT_LIST_LIMIT } },
          { name: 'cursor', in: 'query', schema: str, description: 'nextCursor of the previous page.' },
        ],
        responses: { '200': answer('BasketList', 'One page of baskets'), default: failure },
      },
    },
    '/baskets/{id}': { get: { operationId: 'getBasket', summary: 'One basket', parameters: [id], responses: { '200': answer('Basket', 'The basket'), default: failure } } },
    '/baskets/{id}/quote': post('quoteBasket', 'Estimate a purchase, no wallet needed', 'QuoteRequest', 'Quote', { parameters: [id] }),
    '/auth/request': post('requestSignIn', 'The text a wallet signs to sign in', 'SignInRequest', 'SignInMessage'),
    '/auth/token': post('signIn', 'Exchange the signature for a 24-hour token', 'SignInProof', 'SignIn'),
    '/baskets/{id}/buy': post('buyBasket', 'Unsigned transaction that buys the basket', 'BuyRequest', 'Buy', { parameters: [id], ...signedIn }),
    '/baskets/{id}/sell': post('sellBasket', "Unsigned transaction that sells part or all of the wallet's holding of the basket", 'SellRequest', 'Sell', { parameters: [id], ...signedIn }),
    '/orders/{id}': {
      get: { operationId: 'getOrder', summary: 'Where a buy or a sale stands, checked on chain', parameters: [id], responses: { '200': answer('Order', 'The order'), default: failure }, ...signedIn },
      ...post('reportTransaction', 'Report the transaction the wallet sent, so that BAG records the trade', 'TransactionReport', 'Order', { parameters: [id], ...signedIn }),
    },
  },
  components: {
    securitySchemes: {
      apiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key', description: 'Optional. Raises the rate limits.' },
      wallet: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'The token of /auth/token.' },
    },
    schemas: {
      Token: obj({ address, symbol: str, decimals: int, native: bool }),
      BasketAsset: obj({ address, symbol: str, decimals: int, weightBps: int, logoUrl: orNull(str) }),
      Basket: obj({
        id: str, name: str, symbol: str, description: str, chain: chains, chainId: int, version: int, createdAt: str,
        assets: list(ref('BasketAsset')), minInvestmentUsd: { type: 'number' }, performanceFeeBps: int, payTokens: list(ref('Token')), definitionUrl: str,
      }),
      BasketList: obj({ baskets: list(ref('Basket')), nextCursor: orNull(str) }),
      BuyLeg: obj({ address, symbol: str, decimals: int, spendRaw: raw, expectedOutRaw: orNull(raw), minOutRaw: orNull(raw) }),
      Adjustment: obj({ rule: str, unavailable: list(obj({ address, symbol: str })) }),
      Approval: obj({ token: address, spender: address, amountRaw: raw }),
      Transaction: obj({ chainId: int, from: address, to: address, data: { type: 'string', pattern: '^0x[0-9a-fA-F]*$' }, value: raw }),
      QuoteRequest: obj({ payToken: address, amountRaw: raw, version: int }, ['version']),
      Quote: obj({ ...purchase, complete: bool, quotedAt: time }),
      SignInRequest: obj({ account: address }),
      SignInMessage: obj({ account: address, nonce: str, message: { type: 'string', description: 'Sign exactly this text with personal_sign.' }, expiresAt: time }),
      SignInProof: obj({ account: address, nonce: str, signature: { type: 'string', pattern: '^0x[0-9a-fA-F]+$' } }),
      SignIn: obj({ account: address, token: str, expiresAt: time }),
      BuyRequest: obj({ payToken: address, amountRaw: raw, version: int, acceptedPriceImpactBps: acceptedImpact }, ['acceptedPriceImpactBps']),
      Buy: obj({ ...purchase, account: address, ...signable }),
      SellRequest: obj({ receiveToken: address, fractionBps: { type: 'integer', minimum: 1, maximum: 10000, description: 'Part of the holding to sell; 10000 is all of it.' } }),
      SellLeg: obj({ address, symbol: str, decimals: int, amountRaw: raw, expectedOutRaw: orNull(raw), minOutRaw: raw }),
      PerformanceFee: obj({ rateBps: int, expectedRaw: orNull(raw) }),
      Sell: obj({
        basketId: str, chain: chains, chainId: int, account: address, fractionBps: int, receiveToken: ref('Token'), legs: list(ref('SellLeg')),
        expectedOutRaw: orNull(raw), minOutRaw: raw, performanceFee: nullableRef('PerformanceFee'), ...signable,
      }),
      TransactionReport: obj({ txHash: { type: 'string', pattern: '^0x[0-9a-fA-F]{64}$' } }),
      Order: obj({ id: str, side: { type: 'string', enum: ['BUY', 'SELL'] }, basketId: str, status: { type: 'string', enum: [...API_ORDER_STATUSES] }, txHash: orNull(str), failureCode: orNull(str), createdAt: str }),
      Error: obj({ error: obj({ code: { type: 'string', enum: Object.keys(API_ERROR_STATUS) }, message: str, details: { type: 'object' } }, ['details']) }),
    },
  },
};
