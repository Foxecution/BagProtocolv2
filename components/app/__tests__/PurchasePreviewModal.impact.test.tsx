// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const start = vi.fn();
vi.mock('@/lib/wallet-context', () => ({
  useWallet: () => ({ hasProvider: true, isConnected: true, walletAddress: '0x' + '5'.repeat(40), authUser: { id: 'u1' }, connect: vi.fn(), signIn: vi.fn(), error: null, authError: null }),
}));
vi.mock('@/hooks/use-purchase-execution', () => ({
  usePurchaseExecution: () => ({
    state: { phase: 'awaiting_price_impact_confirmation', intent: null, priceImpactNotice: { reason: 'PRICE_IMPACT', message: '', priceImpactBps: 647, maxPriceImpactBps: 500, inputUsd: null, outputUsd: null } },
    start, confirmPriceImpact: vi.fn(), reset: vi.fn(),
  }),
}));
vi.mock('@/hooks/use-purchase-prefetch', () => ({ usePurchasePrefetch: () => ({ take: () => undefined }), purchasePrefetchKey: () => 'k' }));
vi.mock('@/hooks/use-purchase-options', () => ({ usePurchaseOptions: () => ({ options: null, isStale: false, refresh: vi.fn() }), resolveSelectedProviderId: () => null }));

const { PurchasePreviewModal } = await import('../PurchasePreviewModal');

it('the price impact box shows its tick, and only then lets the buyer continue', () => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ inputAssets: [] }) })));
  render(<PurchasePreviewModal bagId="b1" bagName="Test" onClose={() => {}} />);
  const box = screen.getByLabelText(/I understand the risks/) as HTMLInputElement;
  const go = screen.getByRole('button', { name: 'Continue anyway' });
  expect(go).toBeDisabled();
  fireEvent.click(box);
  expect(box.checked).toBe(true);
  expect(go).toBeEnabled();
  vi.unstubAllGlobals();
});
