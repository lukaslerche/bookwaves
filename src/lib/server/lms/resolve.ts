import { getConfig } from '#lib/server/config.js';
import type { LibraryManagementSystem } from '../../lms/lms';
import { createMockLMS } from './mock';
import { AlmaLMS } from './alma';

let cached: LibraryManagementSystem | null = null;

export function getLms(): LibraryManagementSystem {
	return (cached ??= createLms());
}

// Login attempts and diagnostic requests must not mutate the shared Checkout user.
export function createLms(): LibraryManagementSystem {
	const { lms: lmsConfig, login, checkout } = getConfig();
	const coverImageProvider = lmsConfig.cover_image_provider;

	if (lmsConfig.type === 'alma') {
		if (!lmsConfig.api_key) {
			throw new Error('Missing Alma API key in configuration (lms.api_key)');
		}
		return new AlmaLMS({
			apiKey: lmsConfig.api_key,
			pinLogin: login?.mode === 'username_password_or_pin',
			checkoutProfiles: checkout?.profiles,
            translateAPIResponses: lmsConfig.translate_api_responses,
			coverImageProvider
		});
	}

	return createMockLMS({ coverImageProvider });
}
