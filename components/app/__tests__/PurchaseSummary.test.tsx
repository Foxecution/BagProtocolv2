// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { PurchaseSummary } from '../PurchasePreviewModal';

afterEach(cleanup);
const show = (metrics: object | null, loading = false) => {
  render(<PurchaseSummary network="Base Sepolia" paidUsd="100" quotedUsd={null} loading={loading} candidate={(metrics && { metrics }) as never} />);
  const rows = [...screen.getByTestId('purchase-summary').querySelectorAll('dl > div, div')].filter((d) => d.querySelector(':scope > dt'));
  return Object.fromEntries(rows.map((d) => [d.querySelector('dt')!.textContent, d.querySelector('dd')!.textContent]));
};

it('states the minimum, the slippage limit and the price impact on their own lines', () => {
  expect(show({ quotedOutputUsd: 99, minimumGuaranteedOutputUsd: 98, requestedSlippageBps: 100, providerMetadata: { priceImpact: { impactBps: 42 } } })).toMatchObject({
    'You get at least': '≈ $98.00',
    'Slippage limit': '1.00%',
    'Price impact': '0.42%',
  });
});

it('an unknown number is never shown as zero', () => {
  const rows = show({ quotedOutputUsd: 99, minimumGuaranteedOutputUsd: null, providerMetadata: {} });
  expect(rows['You get at least']).not.toMatch(/\d/);
  expect(rows['Price impact']).not.toMatch(/\d/);
  expect(rows).not.toHaveProperty('Slippage limit');
});
