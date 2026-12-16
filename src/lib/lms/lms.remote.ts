// These are the remote function calls to interact with the LMS from the client side (browser, +page.svelte)

import { command, getRequestEvent, query } from '$app/server';
import type {
	LibraryManagementSystem,
	LmsActionResult,
	LmsFee,
	LmsPickup,
	LmsRequest
} from './lms';
import { createLms, getLms } from '../server/lms/resolve';
import * as v from 'valibot';
import {
	ADMIN_LMS_COOKIE_NAME,
	AUTH_COOKIE_NAME,
	clearAuthCookie,
	getAuthUserFromCookies,
	setAuthCookie
} from '#lib/server/auth-cookies.js';
import { logger } from '#lib/server/logger.js';
import { getConfig } from '#lib/server/config.js';

const lms: LibraryManagementSystem = getLms();

// Queries can neither write cookies nor read `event.url`, so only commands
// clear a stale auth cookie.
async function resumeUserFromCookie({ clearStaleCookie }: { clearStaleCookie: boolean }) {
	const event = getRequestEvent();
	const cookieUser = event?.cookies.get(AUTH_COOKIE_NAME);

	if (cookieUser) {
		const ok = await lms.resumeUserSession(cookieUser);
		if (ok) return cookieUser;

		if (event && clearStaleCookie) {
			clearAuthCookie(event.cookies, event.url);
		}
		await lms.logoutUser();
	}

	return null;
}

export const getHealth = query(async () => lms.getHealth());
export const getAccount = query(async () => {
	await resumeUserFromCookie({ clearStaleCookie: false });
	return lms.getAccount();
});
export const getLoans = query(async () => {
	await resumeUserFromCookie({ clearStaleCookie: false });
	return lms.getLoans();
});
export const getRequests = query(async (): Promise<LmsRequest[]> => {
	await resumeUserFromCookie({ clearStaleCookie: false });
	return lms.getRequests();
});
export const getPickups = query(async (): Promise<LmsPickup[]> => {
	await resumeUserFromCookie({ clearStaleCookie: false });
	return lms.getPickups();
});
export const getFees = query(async (): Promise<LmsFee[]> => {
	await resumeUserFromCookie({ clearStaleCookie: false });
	return lms.getFees();
});

const LoginSchema = v.object({
	user: v.string(),
	loginSecret: v.optional(v.string())
});

export const loginUser = command(LoginSchema, async ({ user, loginSecret }) => {
	const { cookies, url } = getRequestEvent();
	const normalizedUser = user.trim();
    let checkResult = 'success';
	// Validate on a separate client: LMS login sets its current user even before the block check.
	const attempt = createLms();
	if (!(await attempt.loginUser(normalizedUser, loginSecret))) {
        logger.debug("Failed credential check");
		clearAuthCookie(cookies, url);
		await lms.logoutUser();
		return 'invalid' as const;
	}

    try {
        const config = getConfig();
        const feeBlockThreshold = config.checkout?.fee_block_threshold;
        checkResult = await attempt.performUserChecks(
            normalizedUser,
            config.checkout?.block_blocked_users == true,
            config.checkout?.block_inactive_users == true,
            typeof feeBlockThreshold === 'number' ? feeBlockThreshold : 0
        )
        logger.debug(`check result is "${checkResult}"`);
    } catch {
        logger.warn('Unable to check user in ALMA during Checkout login');
        return 'unavailable' as const;
    }
    
    if (checkResult === 'success') {
        setAuthCookie(cookies, normalizedUser, url);
        return 'success' as const;
    } else {
        return checkResult;
    }
});

// Diagnostics have their own cookie and restore it only onto an isolated client.
async function adminDiagnosticLms() {
	const diagnostic = createLms();
	const user = getAuthUserFromCookies(getRequestEvent().cookies, ADMIN_LMS_COOKIE_NAME);
	if (user) await diagnostic.resumeUserSession(user);
	return diagnostic;
}

export const adminLoginUser = command(LoginSchema, async ({ user, loginSecret }) => {
	const { cookies, url } = getRequestEvent();
	const normalizedUser = user.trim();
	const ok = await createLms().loginUser(normalizedUser, loginSecret);
	if (ok) {
		setAuthCookie(cookies, normalizedUser, url, ADMIN_LMS_COOKIE_NAME);
	} else {
		clearAuthCookie(cookies, url, ADMIN_LMS_COOKIE_NAME);
	}
	return ok;
});

export const adminLogoutUser = command(() => {
	const { cookies, url } = getRequestEvent();
	clearAuthCookie(cookies, url, ADMIN_LMS_COOKIE_NAME);
});

export const adminGetAccount = query(async () => (await adminDiagnosticLms()).getAccount());

export const resumeCurrentUserSession = command(async () =>
	Boolean(await resumeUserFromCookie({ clearStaleCookie: true }))
);

export const logoutUser = command(async () => {
	const event = getRequestEvent();
	if (event) {
		clearAuthCookie(event.cookies, event.url);
	}
	return lms.logoutUser();
});

const CheckoutContextSchema = v.object({
	checkoutProfileId: v.optional(v.string()),
	library: v.optional(v.string()),
	circDesk: v.optional(v.string())
});

const CheckoutCommandSchema = v.object({
	barcode: v.string(),
	context: v.optional(CheckoutContextSchema)
});

// The checkout context is optional: lookups outside a checkout terminal (the
// gate and reader pages) simply get no return directive.
export const getItem = query(
	v.object({
		...CheckoutCommandSchema.entries,
		// Isolate each Book Info request from any cached or still in-flight query.
		bookInfoLookup: v.optional(v.object({ id: v.number(), includeLoanEvidence: v.boolean() })),
		// Use a fresh pre-scan observation for each Return lookup.
		returnLookupId: v.optional(v.number())
	}),
	async ({ barcode, context, bookInfoLookup, returnLookupId }) => {
		if (returnLookupId !== undefined)
			return lms.getItem(barcode, context, {
				includeLoanEvidence: true,
				allowMetadataFallback: true
			});
		const mode = bookInfoLookup && getConfig().checkout?.security_sync;
		const observation = mode === 'observe' || mode === 'sync' ? bookInfoLookup : undefined;
		return lms.getItem(barcode, context, observation);
	}
);

async function circulateItem(
	client: LibraryManagementSystem,
	action: 'borrow' | 'return',
	{ barcode, context }: v.InferOutput<typeof CheckoutCommandSchema>
): Promise<LmsActionResult> {
	try {
		return action === 'borrow'
			? await client.borrowItem(barcode, context)
			: await client.returnItem(barcode, context);
	} catch (error) {
		logger.error({ err: error, barcode, action }, 'Circulation command failed');
		return { ok: false, reason: `Unexpected error while ${action}ing item` };
	}
}

export const borrowItem = command(CheckoutCommandSchema, async (input) => {
	await resumeUserFromCookie({ clearStaleCookie: true });
	return circulateItem(lms, 'borrow', input);
});

export const returnItem = command(CheckoutCommandSchema, async (input) => {
	await resumeUserFromCookie({ clearStaleCookie: true });
	return circulateItem(lms, 'return', input);
});

export const adminBorrowItem = command(CheckoutCommandSchema, async (input) =>
	circulateItem(await adminDiagnosticLms(), 'borrow', input)
);

export const adminReturnItem = command(CheckoutCommandSchema, async (input) =>
	circulateItem(await adminDiagnosticLms(), 'return', input)
);
