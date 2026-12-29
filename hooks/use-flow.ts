'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { describeWalletError } from '@/lib/blockchain/wallet-error';
import { sendWithWallet } from '@/lib/bridge-router/wallets';
import { follow, prepareNext, recordRun, recordSent, startFlow, stepsDeps, type FlowQuote, type Money, type Step } from '@/lib/steps';
import { FlowWaiting, agreedFor, runFlow, type FlowDeps, type SavedFlow } from '@/lib/steps/run';
import { loadSavedFlow, storeSavedFlow } from '@/lib/steps/saved';
import { useStellarWallet } from '@/lib/stellar/wallet-context';
import { useWallet } from '@/lib/wallet-context';

// One chain of steps at a time, kept in this browser until it is finished. Pulls in the Stellar SDK: use it from
// components loaded with next/dynamic.

const NODES_CATCH_UP_MS = 3_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function useFlow() {
  const { walletAddress, isConnected } = useWallet();
  const { signer } = useStellarWallet();
  const [saved, setSaved] = useState<SavedFlow | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [end, setEnd] = useState<SavedFlow | null>(null);
  const running = useRef(false);
  const gone = useRef(false);

  useEffect(() => {
    gone.current = false;
    setSaved(loadSavedFlow());
    return () => {
      gone.current = true;
    };
  }, []);

  const save = useCallback((next: SavedFlow | null) => {
    setSaved(next);
    storeSavedFlow(next);
  }, []);

  const wallets = { evm: isConnected ? walletAddress : null, stellar: signer };
  const latest = useRef(wallets);
  latest.current = wallets;

  const run = useCallback(
    async (from: SavedFlow) => {
      if (running.current) return;
      running.current = true;
      setError(null);
      setEnd(null);
      setStep('Preparing…');
      const deps: FlowDeps = {
        prepare: (s) => prepareNext(s.flow, { evm: s.owner, stellar: s.stellar }),
        ran: (s, receipt) => recordRun(s.flow, { kind: 'RUN', network: s.sent!.network, until: s.sent!.until } as Parameters<typeof recordRun>[1], stepsDeps(s.sent!.network).steps, s.owner, receipt),
        paid: (s, stage, hash) => recordSent(s.flow, stage, hash),
        follow: (flow) => follow(flow),
        send: (call) => {
          const { evm, stellar } = latest.current;
          // The money belongs to the wallet the chain was started with.
          if (call.kind === 'evm' ? evm?.toLowerCase() !== from.owner.toLowerCase() : stellar?.address !== from.stellar) throw new Error('Connect the wallet you started with to go on.');
          return sendWithWallet(call, latest.current);
        },
        receipt: async (network, hash) => {
          const receipt = await stepsDeps(network).client.waitForTransactionReceipt({ hash, timeout: 180_000 });
          await sleep(NODES_CATCH_UP_MS);
          return receipt;
        },
        save,
        step: setStep,
        sleep,
        cancelled: () => gone.current,
      };
      try {
        save(from);
        setEnd(await runFlow(deps, from));
        save(null);
      } catch (err) {
        const { message, rejected } = describeWalletError(err);
        if (!(err instanceof FlowWaiting && gone.current)) setError(rejected ? 'You rejected the request in your wallet. Nothing more was sent.' : message);
      } finally {
        running.current = false;
        setStep(null);
      }
    },
    [save]
  );

  const start = useCallback(
    (money: Money, steps: Step[], quote: FlowQuote) => {
      const { evm, stellar } = latest.current;
      const now = Date.now();
      return run({ flow: startFlow(`${now}`, now, money, steps), owner: evm as SavedFlow['owner'], stellar: stellar?.address, sent: null, agreed: agreedFor(money, quote.stages) });
    },
    [run]
  );
  const resume = useCallback(async () => {
    const flow = loadSavedFlow() ?? saved;
    if (flow) await run(flow);
  }, [run, saved]);
  const forget = useCallback(() => {
    save(null);
    setError(null);
  }, [save]);

  return { saved, step, busy: step !== null, error, end, start, resume, forget };
}
