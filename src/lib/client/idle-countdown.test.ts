import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createIdleCountdown, isIdleCountdownWarning } from './idle-countdown.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it('warns in the last 20 seconds and gives a full timeout when reset between ticks', () => {
	const onExpired = vi.fn();
	const countdown = createIdleCountdown({ seconds: 25, onExpired });
	countdown.start();

	vi.advanceTimersByTime(4999);
	expect(isIdleCountdownWarning(countdown.getRemainingSeconds())).toBe(false);
	vi.advanceTimersByTime(1);
	expect(isIdleCountdownWarning(countdown.getRemainingSeconds())).toBe(true);
	vi.advanceTimersByTime(900);
	countdown.reset();
	expect(countdown.getRemainingSeconds()).toBe(25);
	vi.advanceTimersByTime(24999);
	expect(onExpired).not.toHaveBeenCalled();
	vi.advanceTimersByTime(1);
	expect(onExpired).toHaveBeenCalledTimes(1);
	countdown.reset();
	vi.advanceTimersByTime(30000);
	expect(onExpired).toHaveBeenCalledTimes(1);
});

it('warns immediately on a short timeout and cannot expire after being stopped', () => {
	const onExpired = vi.fn();
	const countdown = createIdleCountdown({ seconds: 3, onExpired });
	countdown.start();
	expect(isIdleCountdownWarning(countdown.getRemainingSeconds())).toBe(true);
	vi.advanceTimersByTime(2000);
	countdown.stop();
	vi.advanceTimersByTime(10000);
	expect(onExpired).not.toHaveBeenCalled();
});
