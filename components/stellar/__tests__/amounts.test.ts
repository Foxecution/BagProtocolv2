import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { profitText } from '@/components/octopus/StellarStrategyPanel';
import { DENSITY_BOOT_SCRIPT, THEME_BOOT_SCRIPT } from '@/components/ui/boot-scripts';
import { splitAmount } from '../StellarSwap';

describe('splitAmount', () => {
  it('spends exactly the amount, whatever the rounding', () => {
    for (const amount of [1n, 10n, 100_000_001n, 999_999_999_999n]) {
      const parts = splitAmount(amount, [3334, 3333, 3333]);
      expect(parts.reduce((a, b) => a + b, 0n)).toBe(amount);
    }
    expect(splitAmount(100n, [7000, 3000])).toEqual([70n, 30n]);
  });
});

describe('profitText', () => {
  it('shows a loss as a loss and never divides by zero', () => {
    expect(profitText(-6_492_800n, 1_000_000_000n)).toMatch(/^[-−]0\.64928 \([-−]0\.6\d%\)$/);
    expect(profitText(5n, 0n)).not.toMatch(/NaN|Infinity/);
  });
});

describe('boot scripts', () => {
  it('come from a file the server can read as text', () => {
    expect(typeof (THEME_BOOT_SCRIPT + DENSITY_BOOT_SCRIPT)).toBe('string');
    expect(readFileSync('components/ui/boot-scripts.ts', 'utf8')).not.toMatch(/^['"]use client['"]/m);
  });
});
