import { beforeEach, expect, it, vi } from 'vitest';
import { goto } from '$app/navigation';
import { logoutUser } from '#lib/lms/lms.remote.js';
import { clearAuthUser } from '#lib/stores/auth.js';
import { clearCheckoutSession } from '#lib/stores/checkout-session.js';
import { openAccountAfterCheckout } from './summary-navigation.js';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('#lib/lms/lms.remote.js', () => ({ logoutUser: vi.fn() }));
vi.mock('#lib/stores/auth.js', () => ({ clearAuthUser: vi.fn() }));
vi.mock('#lib/stores/checkout-session.js', () => ({ clearCheckoutSession: vi.fn() }));

beforeEach(() => vi.resetAllMocks());

it('takes the borrower to their account without logging out and preserves kiosk context', async () => {
	await openAccountAfterCheckout('borrow', '?checkout_profile_id=desk');

	expect(logoutUser).not.toHaveBeenCalled();
	expect(clearAuthUser).not.toHaveBeenCalled();
	expect(clearCheckoutSession).toHaveBeenCalledOnce();
	expect(goto).toHaveBeenCalledExactlyOnceWith('/checkout/account?checkout_profile_id=desk', {
		invalidateAll: true
	});
});

it('waits for stale client and server authentication to clear before loading the account page after return', async () => {
	const logout = Promise.withResolvers<boolean>();
	vi.mocked(logoutUser).mockReturnValue(
		Object.assign(logout.promise, { updates: () => logout.promise })
	);
	const navigation = openAccountAfterCheckout('return', '?checkout_profile_id=desk');
	expect(clearAuthUser).toHaveBeenCalledOnce();
	expect(logoutUser).toHaveBeenCalledOnce();
	expect(goto).not.toHaveBeenCalled();

	logout.resolve(true);
	await navigation;

	expect(clearCheckoutSession).toHaveBeenCalledOnce();
	expect(goto).toHaveBeenCalledExactlyOnceWith('/checkout/account?checkout_profile_id=desk', {
		invalidateAll: true
	});
});

it('does not navigate after close or idle expiry wins over a pending return logout', async () => {
	const logout = Promise.withResolvers<boolean>();
	vi.mocked(logoutUser).mockReturnValue(
		Object.assign(logout.promise, { updates: () => logout.promise })
	);
	const controller = new AbortController();
	const navigation = openAccountAfterCheckout('return', '', controller.signal);
	controller.abort();
	logout.resolve(true);

	await expect(navigation).rejects.toMatchObject({ name: 'AbortError' });
	expect(goto).not.toHaveBeenCalled();
	expect(clearCheckoutSession).not.toHaveBeenCalled();
});

it('does not open a possibly still signed-in account after a failed return logout', async () => {
	vi.mocked(logoutUser).mockResolvedValue(false);
	await expect(openAccountAfterCheckout('return', '')).rejects.toThrow();
	expect(goto).not.toHaveBeenCalled();
	expect(clearCheckoutSession).not.toHaveBeenCalled();
});
