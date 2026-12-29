// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CreateSteps } from '../CreateSteps';

afterEach(cleanup);
const steps = (missing: string | null) => [
  { title: 'Assets', missing, body: <input aria-label="asset" defaultValue="" /> },
  { title: 'Weights', missing: null, body: <p>weights</p> },
  { title: 'Review', missing: null, body: <button type="button">Deploy</button> },
];

describe('CreateSteps', () => {
  it('says what is missing and opens the next step only once it is complete; going back keeps what was typed', () => {
    const { rerender } = render(<CreateSteps steps={steps('Pick an asset')} aside={<p>bag</p>} />);
    expect(screen.getByRole('button', { name: 'Pick an asset' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Review/ })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('asset'), { target: { value: 'WETH' } });

    rerender(<CreateSteps steps={steps(null)} aside={<p>bag</p>} />);
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('region', { name: 'Weights' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Deploy' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByLabelText('asset')).toHaveValue('WETH');
  });

  it('once publishing has begun, only the last step is open', () => {
    render(<CreateSteps locked steps={steps(null)} aside={<p>bag</p>} />);
    expect(screen.getByRole('button', { name: 'Deploy' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
    expect(screen.getByRole('button', { name: /Assets/ })).toBeDisabled();
  });
});
