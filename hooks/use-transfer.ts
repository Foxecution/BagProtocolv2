'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { describeWalletError } from '@/lib/blockchain/wallet-error';
import { quote, status, type QuoteRequest, type RouteOption } from '@/lib/bridge-router';
import { StillOnTheWay, followTransfer, startTransfer, type Transfer, type TransferDeps, type TransferEnd } from '@/lib/bridge-router/transfer';
import { retryBasket, settleBasket, startBasket, takeBack, type BasketAsk } from '@/lib/bridge-router/basket';
import { retryStellarBasket, settleStellarBasket, startStellarBasket, stellarSide, takeBackStellar, type StellarAsk, type StellarPlan, type StellarSide } from '@/lib/bridge-router/stellar-basket';
import { loadTransfer, storeTransfer } from '@/lib/bridge-router/saved';
import { sendWithWallet } from '@/lib/bridge-router/wallets';
import { useStellarWallet } from '@/lib/stellar/wallet-context';
import { useWallet } from '@/lib/wallet-context';

// One transfer between networks at a time, kept in this browser until it has arrived. Pulls in the Stellar SDK: use it
// from components loaded with next/dynamic.

export function useTransfer() {
  const { walletAddress, isConnected } = useWallet();
  const { signer } = useStellarWallet();
  const [saved, setSaved] = useState<Transfer | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [end, setEnd] = useState<TransferEnd | null>(null);
  const running = useRef(false);
  const gone = useRef(false);

  useEffect(() => {
    gone.current = false;
    setSaved(loadTransfer());
    return () => {
      gone.current = true;
    };
  }, []);

  const save = useCallback((next: Transfer | null) => {
    setSaved(next);
    storeTransfer(next);
  }, []);

  const wallets = { evm: isConnected ? walletAddress : null, stellar: signer };
  const latest = useRef(wallets);
  latest.current = wallets;

  const run = useCallback(
    async (job: (deps: TransferDeps, side: StellarSide) => Promise<TransferEnd>): Promise<TransferEnd | null> => {
      if (running.current) return null;
      running.current = true;
      setError(null);
      setEnd(null);
      setStep('Preparing…');
      try {
        const side = stellarSide(() => latest.current.stellar);
        const deps: TransferDeps = {
          quote,
          status,
          send: (call) => sendWithWallet(call, latest.current),
          save,
          step: setStep,
          sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
          cancelled: () => gone.current,
          settle: (transfer, basket, hash) => (basket.network === 'stellar' ? settleStellarBasket(deps, transfer, basket, side) : settleBasket(deps, transfer, basket, hash)),
        };
        const done = await job(deps, side);
        setEnd(done);
        return done;
      } catch (err) {
        const { message, rejected } = describeWalletError(err);
        if (!(err instanceof StillOnTheWay && gone.current)) setError(rejected ? 'You rejected the request in your wallet.' : message);
        return null;
      } finally {
        running.current = false;
        setStep(null);
      }
    },
    [save]
  );

  const start = useCallback((request: QuoteRequest, option: RouteOption) => run((deps) => startTransfer(deps, request, option)), [run]);
  const resume = useCallback(() => {
    const transfer = loadTransfer() ?? saved;
    return transfer ? run((deps) => followTransfer(deps, transfer)) : Promise.resolve(null);
  }, [run, saved]);
  const buy = useCallback((ask: BasketAsk, option: RouteOption) => run((deps) => startBasket(deps, ask, option)), [run]);
  const buyOnStellar = useCallback((ask: StellarAsk, plan: StellarPlan) => run((deps) => startStellarBasket(deps, ask, plan)), [run]);
  /** For a basket whose money arrived without the purchase. */
  const onHeld = (job: (deps: TransferDeps, transfer: Transfer, side: StellarSide) => Promise<TransferEnd>) => {
    const transfer = loadTransfer() ?? saved;
    return transfer?.basket ? run((deps, side) => job(deps, transfer, side)) : Promise.resolve(null);
  };
  const onStellar = (transfer: Transfer) => transfer.basket?.network === 'stellar';
  const buyAgain = () => onHeld((deps, transfer, side) => (onStellar(transfer) ? retryStellarBasket(deps, transfer, side) : retryBasket(deps, transfer)));
  const moneyBack = () => onHeld((deps, transfer, side) => (onStellar(transfer) ? takeBackStellar(deps, transfer, side) : takeBack(deps, transfer)));
  const forget = useCallback(() => save(null), [save]);
  const clear = useCallback(() => {
    setEnd(null);
    setError(null);
  }, []);

  return { saved, step, busy: step !== null, error, end, start, resume, buy, buyOnStellar, buyAgain, moneyBack, forget, clear };
}
