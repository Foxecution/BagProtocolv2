// Registers @testing-library/jest-dom's matchers (toBeInTheDocument,
// toHaveAttribute, toBeDisabled, ...) for every test file — needed by the
// app/**/*.test.tsx component suite; harmless no-op import for the
// existing lib/**/hooks/** suites, which don't use these matchers.
import '@testing-library/jest-dom/vitest';

// Unit tests state the contracts they need. The live test network addresses in lib/config/deployments.ts must not
// decide whether they pass: a test for "no composer on this chain" would break the day one is deployed there.
import { DEPLOYMENTS } from './lib/config/deployments';
for (const chain of Object.keys(DEPLOYMENTS) as (keyof typeof DEPLOYMENTS)[]) DEPLOYMENTS[chain] = {};
