// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Copy } from 'lucide-react';
import { MoreMenu } from '../MoreMenu';

afterEach(cleanup);

describe('MoreMenu', () => {
  it('runs the chosen action once and closes; Escape closes without running anything', () => {
    const onSelect = vi.fn();
    render(<MoreMenu items={[{ label: 'Copy link', icon: Copy, onSelect }]} />);
    const button = screen.getByRole('button', { name: 'More actions' });
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.click(button);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(onSelect).not.toHaveBeenCalled();

    fireEvent.click(button);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy link' }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
