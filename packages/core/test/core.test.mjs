import { expect, test } from 'vitest';
import { calculateCost, canTransition, getTransitionUpdates, isTerminalStatus, jobStates } from '../dist/index.js';

test('all state pairs obey the lifecycle and timestamps', () => {
  const allowed = ['pending:queued','pending:cancelled','queued:running','queued:cancelled','running:queued','running:completed','running:failed','running:cancelled','running:interrupted','interrupted:queued','interrupted:cancelled','interrupted:failed'];
  for (const from of jobStates) for (const to of jobStates) {
    expect(canTransition(from, to)).toBe(allowed.includes(from + ':' + to));
    if (!canTransition(from, to)) expect(() => getTransitionUpdates(from, to)).toThrow();
  }
  const now = new Date();
  expect(getTransitionUpdates('pending','queued',now).queuedAt).toBe(now);
  expect(getTransitionUpdates('queued','running',now).startedAt).toBe(now);
  expect(getTransitionUpdates('running','failed',now).completedAt).toBe(now);
  expect(jobStates.filter(isTerminalStatus)).toEqual(['completed','failed','cancelled']);
});

test('provider costs round duration up and preserve microdollar precision with zero platform fee', () => {
  expect(calculateCost(30000n, 100)).toEqual({
    gpuSeconds: 30, gpuMinutes: 0.5, ratePerSecond: '0.000278',
    cloudCostUsd: '0.008333', scopeFeeUsd: '0.000000', totalCostUsd: '0.008333',
  });
  expect(calculateCost(1001n, 800).gpuSeconds).toBe(2);
  expect(calculateCost(3600000n, 450).totalCostUsd).toBe('4.500000');
  expect(calculateCost(0n, 70).totalCostUsd).toBe('0.000000');
  expect(() => calculateCost(-1n, 100)).toThrow();
});
