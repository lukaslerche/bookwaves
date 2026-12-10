import { loadMiddlewareReaders } from '#lib/server/middlewareReaders.js';

export async function load() {
	const { config, middlewareReaders } = await loadMiddlewareReaders({ operatingMode: 'host' });

	const tagging = config.tagging;
	const taggingFormats = tagging?.formats ?? [];
	const focus = tagging?.focus;
	const whitelist = (tagging?.whitelist?.values ?? [])
		.filter((value) => typeof value === 'string')
		.map((value) => value.trim())
		.filter((value) => value.length > 0);

	return {
		middlewareReaders,
		whitelist,
		focus,
		taggingFormats,
		labelFormatAsLocation: tagging?.label_format_as_location ?? false
	};
}
