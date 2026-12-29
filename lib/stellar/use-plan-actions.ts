'use client';

import type { Plan } from '@bagprotocol/stellar';
import { autopilot, withReason } from './plans';
import { useStellarAction } from './use-stellar-action';
import { useStellarWallet } from './wallet-context';

/** Stopping a plan and running it from the owner's own wallet. */
export function usePlanActions(onChanged: () => Promise<unknown>) {
  const { signer } = useStellarWallet();
  const action = useStellarAction();

  const stop = (plan: Plan) =>
    signer &&
    action.run('Confirm in your wallet to stop the plan…', async () => {
      const { hash } = await withReason(autopilot.cancel(plan.id, signer));
      await onChanged();
      return { message: 'Stopped. The plan can no longer use your tokens.', hash };
    });

  const runNow = (plan: Plan) =>
    signer &&
    action.run('Confirm the run in your wallet…', async () => {
      const { hash } = await withReason(plan.kind === 'dca' ? autopilot.buy(plan.id, signer, plan) : autopilot.rebalance(plan.id, signer, plan));
      await onChanged();
      return { message: plan.kind === 'dca' ? 'Bought.' : 'Rebalanced.', hash };
    });

  return { ...action, signer, stop, runNow };
}
