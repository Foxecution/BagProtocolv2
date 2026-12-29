import type { PurchaseExecutionError } from '@/lib/server/purchase-execution';
import type { RedeemExecutionError } from '@/lib/server/redeem-execution';
import {
  BalanceUnavailableError,
  ExecutionPriceTooLowError,
  FeeBasisUnavailableError,
  PositionBusyError,
  PriceUnavailableForSaleError,
  SaleNoLongerCoveredError,
  SaleQuoteExpiredError,
} from '@/lib/server/redeem-fee-attestation';
import {
  AnotherSaleOpenError,
  CreatorFrozenError,
  ExecutorMismatchError,
  NothingToSettleError,
  SettlementNotConfiguredError,
  SettlementPlanMissingError,
  SettlementStateChangedError,
} from '@/lib/server/redeem-settlement-attestation';
import { MAX_ACCEPTABLE_PRICE_IMPACT_BPS } from '@/types/purchase-intent';
import { ApiError } from './types';

// The app's typed refusals, in the API's words. Provider messages go to the server log only.

const later = () => new ApiError('TEMPORARILY_UNAVAILABLE', 'This basket cannot be traded right now. Try again shortly.');
const busy = (orderId?: string, retryAfterSeconds?: number) =>
  new ApiError('ORDER_IN_PROGRESS', 'Another trade of this basket by the same wallet is still open. Wait for it, then try again.', {
    ...(orderId ? { orderId } : {}),
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  });

function quoteFailed(side: string, error: { failureCode: string; message: string }): ApiError {
  console.warn(`[partner-api] ${side} refused (${error.failureCode}): ${error.message}`);
  return new ApiError('NO_ROUTE', 'No route can make this trade right now. Try another amount or try again later.');
}

export function purchaseError(error: PurchaseExecutionError): ApiError {
  switch (error.kind) {
    case 'BAG_NOT_FOUND':
      return new ApiError('NOT_FOUND', 'Basket not found.');
    case 'BAG_NOT_LIVE':
    case 'NO_PUBLISHED_RECIPE':
      return new ApiError('BASKET_UNAVAILABLE', 'This basket cannot be bought right now.');
    case 'REGISTRY_INVALID':
      return new ApiError('BASKET_UNAVAILABLE', 'An asset of this basket is not available for trading right now.', { reasons: error.details });
    case 'UNKNOWN_INPUT_ASSET':
      return new ApiError('UNSUPPORTED_TOKEN', 'This token is not accepted for this basket.');
    case 'PREVIEW_ERROR':
      return new ApiError('AMOUNT_NOT_ACCEPTED', error.message);
    case 'ASSETS_UNROUTABLE':
      return new ApiError('NO_ROUTE', `There is no route right now for: ${error.symbols.join(', ')}.`, { symbols: error.symbols });
    case 'QUOTE_FAILED':
      if (error.composerFallback?.reason === 'PRICE_IMPACT') {
        return new ApiError('PRICE_IMPACT_TOO_HIGH', 'This trade would move the price too much. Use a smaller amount, or show the impact to the user and send it back as acceptedPriceImpactBps.', {
          priceImpactBps: error.composerFallback.priceImpactBps,
          limitBps: error.composerFallback.maxPriceImpactBps,
          maxAcceptableBps: MAX_ACCEPTABLE_PRICE_IMPACT_BPS,
        });
      }
      return quoteFailed('buy', { failureCode: error.failureCode, message: error.composerFallback?.message ?? error.message });
    case 'PURCHASE_IN_PROGRESS':
    case 'REDEEM_IN_PROGRESS':
      return busy(error.intentId);
    case 'EXPIRED':
    case 'ROUTE_CHANGED':
      return new ApiError('VERSION_CHANGED', 'The basket changed while this purchase was being prepared. Load it again.');
    default:
      return later();
  }
}

export function redeemError(error: RedeemExecutionError): ApiError {
  switch (error.kind) {
    case 'BAG_NOT_FOUND':
      return new ApiError('NOT_FOUND', 'Basket not found.');
    case 'UNKNOWN_OUTPUT_ASSET':
      return new ApiError('UNSUPPORTED_TOKEN', 'This basket cannot be sold into this token.');
    case 'NO_POSITION':
    case 'NOTHING_TO_SELL':
    case 'INSUFFICIENT_POSITION':
    case 'ZERO_SUPPLY':
      return new ApiError('NO_POSITION', 'BAG has no holding of this basket to sell for this wallet.');
    case 'QUOTE_FAILED':
      return quoteFailed('sale', error);
    case 'REDEEM_IN_PROGRESS':
      return busy(error.intentId, error.retryAfterSeconds);
    case 'REBALANCE_IN_PROGRESS':
      return busy();
    case 'EXPIRED':
    case 'ROUTE_CHANGED':
      return new ApiError('ORDER_CLOSED', 'The position changed while this sale was being prepared. Ask for a new one.');
    default:
      return later();
  }
}

/** Every one of these means that nothing was signed. */
export function settlementError(err: unknown): unknown {
  if (err instanceof ExecutionPriceTooLowError) {
    return new ApiError('PRICE_IMPACT_TOO_HIGH', 'The price for this sale is too far below the market right now. Sell less, or try again later.', { priceImpactBps: err.deviationBps, limitBps: err.maxDeviationBps });
  }
  if (err instanceof PriceUnavailableForSaleError) return new ApiError('NO_ROUTE', 'An asset of this position cannot be priced for sale right now.', { address: err.token });
  if (err instanceof AnotherSaleOpenError) return busy(err.otherIntentId);
  if (err instanceof PositionBusyError) return busy();
  if (err instanceof NothingToSettleError) return new ApiError('NOTHING_TO_TRADE', 'The position already is the token you want to receive.');
  if (err instanceof SaleNoLongerCoveredError || err instanceof SaleQuoteExpiredError || err instanceof SettlementPlanMissingError || err instanceof SettlementStateChangedError || err instanceof ExecutorMismatchError) {
    return new ApiError('ORDER_CLOSED', 'The position changed while this sale was being prepared. Ask for a new one.');
  }
  if (err instanceof BalanceUnavailableError || err instanceof FeeBasisUnavailableError || err instanceof CreatorFrozenError || err instanceof SettlementNotConfiguredError) {
    console.error(`[partner-api] fee settlement refused: ${err.message}`);
    return later();
  }
  return err;
}
