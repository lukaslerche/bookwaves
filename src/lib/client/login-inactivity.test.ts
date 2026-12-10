import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createLoginInactivity } from './login-inactivity.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((settle) => {
		resolve = settle;
	});
	return { promise, resolve };
}

it('does not expire an open login when no timeout is configured', () => {
	const onExpired = vi.fn();
	const inactivity = createLoginInactivity({ onExpired });
	inactivity.recordActivity();
	vi.advanceTimersByTime(120000);
	expect(onExpired).not.toHaveBeenCalled();
});

it('pauses through scan validation and authentication, then gives a failed attempt a full timeout', async () => {
	const onExpired = vi.fn();
	const onTick = vi.fn();
	const inactivity = createLoginInactivity({ seconds: 5, onExpired, onTick });
	const validation = deferred<string>();
	const authentication = deferred<boolean>();

	inactivity.recordActivity();
	vi.advanceTimersByTime(4500);
	const result = inactivity.duringAuthentication(async () => {
		const username = await validation.promise;
		return inactivity.duringAuthentication(async () => {
			expect(username).toBe('scanned-user');
			return authentication.promise;
		});
	});

	vi.advanceTimersByTime(10000);
	inactivity.recordActivity();
	expect(onExpired).not.toHaveBeenCalled();
	validation.resolve('scanned-user');
	await Promise.resolve();
	vi.advanceTimersByTime(10000);
	expect(onExpired).not.toHaveBeenCalled();

	authentication.resolve(false);
	expect(await result).toBe(false);
	expect(onTick).toHaveBeenLastCalledWith(5);
	vi.advanceTimersByTime(4999);
	expect(onExpired).not.toHaveBeenCalled();
	vi.advanceTimersByTime(1);
	inactivity.recordActivity();
	vi.advanceTimersByTime(10000);
	expect(onExpired).toHaveBeenCalledTimes(1);
});

it('restarts after an authentication error and lets deliberate form activity extend the login', async () => {
	const onExpired = vi.fn();
	const inactivity = createLoginInactivity({ seconds: 5, onExpired });
	inactivity.recordActivity();
	await expect(
		inactivity.duringAuthentication(async () => {
			throw new Error('LMS unavailable');
		})
	).rejects.toThrow('LMS unavailable');

	vi.advanceTimersByTime(4800);
	inactivity.recordActivity();
	vi.advanceTimersByTime(4999);
	expect(onExpired).not.toHaveBeenCalled();
	vi.advanceTimersByTime(1);
	expect(onExpired).toHaveBeenCalledTimes(1);
});

it('does not restart a closed login when authentication completes, and a reopened login gets its own timer', async () => {
	const onExpired = vi.fn();
	const login = createLoginInactivity({ seconds: 3, onExpired });
	const authentication = deferred<void>();
	login.recordActivity();
	const pending = login.duringAuthentication(() => authentication.promise);
	login.close();
	login.recordActivity();
	authentication.resolve();
	await pending;
	vi.advanceTimersByTime(10000);
	expect(onExpired).not.toHaveBeenCalled();

	const reopened = createLoginInactivity({ seconds: 3, onExpired });
	reopened.recordActivity();
	vi.advanceTimersByTime(3000);
	expect(onExpired).toHaveBeenCalledTimes(1);
});
