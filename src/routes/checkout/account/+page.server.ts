import type { PageServerLoad } from './$types';
import { getLms } from '#lib/server/lms/resolve.js';
import { clearAuthCookie, getAuthUserFromCookies } from '#lib/server/auth-cookies.js';
import { getConfig, type LoginMode } from '#lib/server/config.js';
import { logger } from '#lib/server/logger.js';
import type { LoginHelpImageConfig } from '#lib/types/login.js';

export const load = (async ({ cookies }) => {
	const lms = getLms();
	const userId = getAuthUserFromCookies(cookies);
	let loginMode: LoginMode = 'username_password';
	let loginHelpImage: LoginHelpImageConfig | undefined;
	let scannerFocusAssist = false;
	let topAlignedModal = false;
    let blockInactiveUsers: boolean = false;

	try {
		const config = getConfig();
		loginMode = config.login?.mode ?? 'username_password';
		loginHelpImage = config.login?.login_help_image;
		scannerFocusAssist = config.login?.scanner_focus_assist ?? false;
		topAlignedModal = config.login?.top_aligned_modal ?? false;
        blockInactiveUsers = config.checkout?.block_inactive_users ?? false;
	} catch (error) {
		logger.error({ err: error }, 'Failed to load login config; defaulting to username/password');
	}

	if (!userId) {
		logger.info('No auth cookie found for checkout/account load');
		await lms.logoutUser();
		return {
			account: null,
			loans: [],
			requests: [],
			pickups: [],
			fees: [],
			authUser: null,
			requiresAuth: true,
			loginMode,
            blockInactiveUsers,
			loginHelpImage,
			scannerFocusAssist,
			topAlignedModal
		};
	}

	const loggedIn = await lms.resumeUserSession(userId);

	if (!loggedIn) {
		logger.warn({ userId }, 'Stored auth cookie failed to login in checkout/account');
		clearAuthCookie(cookies);
		await lms.logoutUser();
		return {
			account: null,
			loans: [],
			requests: [],
			pickups: [],
			fees: [],
			authUser: null,
			requiresAuth: true,
			loginMode,
            blockInactiveUsers,
			loginHelpImage,
			scannerFocusAssist,
			topAlignedModal
		};
	}

	try {
		const account = await lms.getAccount();
		const loans = await lms.getLoans();
		const requests = await lms.getRequests();
		const pickups = await lms.getPickups();
		const fees = await lms.getFees();
		logger.info(
			{
				userId,
				loanCount: loans.length,
				requestCount: requests.length,
				pickupCount: pickups.length,
				feeCount: fees.length
			},
			'Loaded checkout/account data'
		);
		return {
			account,
			loans,
			requests,
			pickups,
			fees,
			authUser: userId,
			requiresAuth: false,
			loginMode,
            blockInactiveUsers,
			loginHelpImage,
			scannerFocusAssist,
			topAlignedModal
		};
	} catch (error) {
		logger.error({ err: error }, 'Failed to load account data');
		clearAuthCookie(cookies);
		await lms.logoutUser();
		return {
			account: null,
			loans: [],
			requests: [],
			pickups: [],
			fees: [],
			authUser: null,
			requiresAuth: true,
			loginMode,
            blockInactiveUsers,
			loginHelpImage,
			scannerFocusAssist,
			topAlignedModal
		};
	}
}) satisfies PageServerLoad;
