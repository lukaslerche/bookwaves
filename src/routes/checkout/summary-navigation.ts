import { goto } from '$app/navigation';
import { resolve } from '$app/paths';
import { logoutUser } from '#lib/lms/lms.remote.js';
import { clearAuthUser } from '#lib/stores/auth.js';
import { clearCheckoutSession, type SessionItemType } from '#lib/stores/checkout-session.js';

export async function openAccountAfterCheckout(
	type: SessionItemType,
	search: string,
	signal?: AbortSignal
) {
	if (type === 'return') {
		// Return is anonymous. Clear both stores before the account load can resume a stale user.
		clearAuthUser();
		if (!(await logoutUser())) throw new Error('Could not clear the active user session');
	}

	// Close or idle expiry may have won while the return logout was pending.
	signal?.throwIfAborted();
	clearCheckoutSession();
	await goto(
		resolve(`/checkout/account${search}` as '/checkout/account' | `/checkout/account?${string}`),
		{
			invalidateAll: true
		}
	);
}
