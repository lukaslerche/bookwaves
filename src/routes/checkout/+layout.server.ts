import type { LayoutServerLoad } from './$types';
import {
	DEFAULT_CHECKOUT_IDLE_TIMEOUT_SECONDS,
	getConfig,
	type LMSConfig
} from '#lib/server/config.js';
import { logger } from '#lib/server/logger.js';

export const load: LayoutServerLoad = async ({ url }) => {
	// Extract query parameters
	const middlewareId = url.searchParams.get('middleware_id');
	const readerId = url.searchParams.get('reader_id');
	const checkoutProfileId = url.searchParams.get('checkout_profile_id');

	// Get config to find middleware details
	let middlewareUrl: string | undefined;
	let middlewareType: string | undefined;
	let checkoutProfile: {
		id: string;
		library: string;
		circulation_desk: string;
		type?: string;
	} | null = null;
	let lmsType: string | undefined;
	let noMediaFoundImageUrl: string | null = null;
	let autoBorrow = true;
	let autoReturn = true;
	let securitySync: NonNullable<LMSConfig['checkout']>['security_sync'] = 'off';
	let idleTimeoutSeconds: number | undefined;
	let hideShelfmarkOn: LMSConfig['hide_shelfmark_on'] = [];
	let suppressIdentifierKeyboard = false;
	let loginIdleTimeoutSeconds: number | undefined;
	let showBookInfo: boolean | undefined;
	let showAccountInfo: boolean | undefined;

	try {
		const config = getConfig();
		lmsType = config.lms.type;
		noMediaFoundImageUrl = config.checkout?.no_media_found_image ?? null;
		idleTimeoutSeconds = config.checkout?.idle_timeout_seconds;
		autoBorrow = config.checkout?.auto_borrow ?? true;
		autoReturn = config.checkout?.auto_return ?? true;
		securitySync = config.checkout?.security_sync ?? 'off';
		hideShelfmarkOn = config.hide_shelfmark_on;
		suppressIdentifierKeyboard = config.login?.suppress_identifier_keyboard ?? false;
		loginIdleTimeoutSeconds = config.login?.idle_timeout_seconds;
		showBookInfo = config.checkout?.show_book_info;
		showAccountInfo = config.checkout?.show_account_info;

		if (middlewareId) {
			const middleware = config.middleware_instances.find((m) => m.id === middlewareId);
			if (middleware) {
				middlewareUrl = middleware.url;
				middlewareType = middleware.type;
				logger.info({ middlewareId }, 'Resolved middleware for checkout layout');
			} else {
				logger.warn({ middlewareId }, 'No middleware found for checkout layout');
			}
		}

		if (checkoutProfileId) {
			checkoutProfile =
				(config.checkout?.profiles ?? []).find((profile) => profile.id === checkoutProfileId) ??
				null;
			if (checkoutProfile) {
				logger.info({ checkoutProfileId }, 'Resolved checkout profile for checkout layout');
			} else {
				logger.warn({ checkoutProfileId }, 'No checkout profile found for checkout layout');
			}
		}
	} catch (error) {
		logger.error({ err: error }, 'Failed to load config for checkout layout');
	}

	return {
		readerConfig: {
			middlewareId: middlewareId || null,
			readerId: readerId || null,
			middlewareUrl,
			middlewareType
		},
		checkoutConfig: {
			autoBorrow,
			autoReturn,
			securitySync,
			showBookInfo: showBookInfo ?? true,
			showAccountInfo: showAccountInfo ?? true,
			idleTimeoutSeconds: idleTimeoutSeconds ?? DEFAULT_CHECKOUT_IDLE_TIMEOUT_SECONDS,
			noMediaFoundImageUrl,
			hideShelfmarkOn
		},
		suppressIdentifierKeyboard,
		loginIdleTimeoutSeconds,
		checkoutProfileId: checkoutProfileId || null,
		checkoutProfile,
		lmsType: lmsType ?? null
	};
};
