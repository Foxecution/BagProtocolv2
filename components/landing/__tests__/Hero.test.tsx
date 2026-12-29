// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import Hero from '../Hero';

afterEach(cleanup);

describe('Hero', () => {
  it('says what BAG is, and that it is test money', () => {
    render(<Hero />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Put your money to work.Everywhere, from one app.');
    expect(screen.getByText(/test money only/i)).toBeInTheDocument();
  });

  it('labels the split as an example', () => {
    render(<Hero />);
    expect(screen.getByText('EXAMPLE')).toBeInTheDocument();
    expect(screen.getByText(/sign on each network/i)).toBeInTheDocument();
  });

  it('recomputes the split for the amount entered; shares add up to 100%', () => {
    render(<Hero />);
    const input = screen.getByLabelText(/amount \(usd\)/i);
    fireEvent.change(input, { target: { value: '2000' } });
    for (const sum of ['$800', '$500', '$400', '$300']) expect(screen.getByText(sum)).toBeInTheDocument();
    const shares = screen.getAllByText(/^\d+%$/).map((el) => parseInt(el.textContent ?? '0', 10));
    expect(shares.reduce((a, b) => a + b, 0)).toBe(100);
    fireEvent.change(input, { target: { value: 'abc' } });
    expect(input).toHaveValue('');
    expect(screen.getAllByText('—')).toHaveLength(4);
  });

  it('links to the app and to the network table', () => {
    render(<Hero />);
    expect(screen.getByRole('link', { name: /launch app/i })).toHaveAttribute('href', '/dashboard');
    expect(screen.getByRole('link', { name: /see what works where/i })).toHaveAttribute('href', '#networks');
  });
});
