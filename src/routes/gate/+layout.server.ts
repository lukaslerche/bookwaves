import type { LayoutServerLoad } from './$types';
import { DEFAULT_GATE_CONFIG, getConfig } from '#lib/server/config.js';
import { logger } from '#lib/server/logger.js';

export const load: LayoutServerLoad = async ({ url }) => {
	// Extract query parameters
	const middlewareId = url.searchParams.get('middleware_id');
	const readerId = url.searchParams.get('reader_id');

	// Get config to find middleware details
	let middlewareUrl: string | undefined;
	let middlewareType: string | undefined;
	let {
		show_all_detected_items: showAllDetectedItems,
		compact,
		alarm_hold_seconds: alarmHoldSeconds,
		hide_item_list: hideItemList
	} = DEFAULT_GATE_CONFIG;
	let showShelfmark = true;

	try {
		const config = getConfig();
		showAllDetectedItems =
			config.gate?.show_all_detected_items ?? DEFAULT_GATE_CONFIG.show_all_detected_items;
		compact = config.gate?.compact ?? DEFAULT_GATE_CONFIG.compact;
		alarmHoldSeconds = config.gate?.alarm_hold_seconds ?? DEFAULT_GATE_CONFIG.alarm_hold_seconds;
		hideItemList = config.gate?.hide_item_list ?? DEFAULT_GATE_CONFIG.hide_item_list;
		showShelfmark = !config.hide_shelfmark_on.includes('gate');
		if (middlewareId) {
			const middleware = config.middleware_instances.find((m) => m.id === middlewareId);
			if (middleware) {
				middlewareUrl = middleware.url;
				middlewareType = middleware.type;
				logger.info({ middlewareId }, 'Resolved middleware for gate layout');
			} else {
				logger.warn({ middlewareId }, 'No middleware found for gate layout');
			}
		}
		logger.debug({ showAllDetectedItems, compact }, 'Loaded gate layout configuration');
	} catch (error) {
		logger.error({ err: error }, 'Failed to load config for gate layout');
	}
	// URL param ?alarm_hold=<seconds> overrides the config (e.g. door vs. staff screen)
	const alarmHoldParam = url.searchParams.get('alarm_hold');
	const alarmHoldFromUrl = Number(alarmHoldParam);
	if (alarmHoldParam && Number.isFinite(alarmHoldFromUrl) && alarmHoldFromUrl >= 0) {
		alarmHoldSeconds = alarmHoldFromUrl;
	}
	// URL param ?hide_item_list=true|false overrides the config (e.g. door vs. staff screen)
	const hideItemListParam = url.searchParams.get('hide_item_list');
	if (hideItemListParam === 'true' || hideItemListParam === 'false') {
			hideItemList = hideItemListParam === 'true';
	}
	return {
		readerConfig: {
			middlewareId: middlewareId || null,
			readerId: readerId || null,
			middlewareUrl,
			middlewareType
		},
		gateConfig: {
			showAllDetectedItems,
			compact,
			showShelfmark,
			alarmHoldMs: alarmHoldSeconds * 1000,
			hideItemList
		}
	};
};
