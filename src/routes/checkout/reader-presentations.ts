import type { RFIDData, RFIDEvent } from '#lib/reader/interface.js';
import { getItemIdentity } from '#lib/stores/checkout-session.js';

const sameDecodedBarcode = (a: RFIDData, b: RFIDData) => (a.mediaId || '') === (b.mediaId || '');

type Observation = { tag: RFIDData; ready: boolean; autoReady: boolean; exclusions: Set<string> };
export type Presentation = Readonly<Pick<Observation, 'tag' | 'ready' | 'autoReady'>>;

type ObservationChange = {
	automaticTrigger: boolean;
	/** The existing presentation handle; reused while the EPC and barcode stay the same. */
	previous?: Presentation;
	/** The current presentation, if it can appear in the review list. */
	current?: Presentation;
};

/** Tracks continuous RFID presence for one Checkout reader. */
export function createReaderPresentations() {
	const present = new Map<string, Observation>();

	function observe({ type, item }: RFIDEvent): ObservationChange {
		const previous = present.get(item.id);
		if (type === 'removed') {
			present.delete(item.id);
			return { automaticTrigger: false, previous };
		}
		const automaticTrigger = type === 'added' || type === 'stable';

		// Snapshot mutable reader data, and remember the last stability report even if an update omits it.
		const reportedStable = type === 'stable' ? true : type === 'unstable' ? false : item.stable;
		const tag = { ...item, stable: reportedStable ?? previous?.tag.stable };
		const identifier = getItemIdentity(tag);
		const continuesPresentation = previous && sameDecodedBarcode(previous.tag, tag);
		// An unchanged stable flag does not establish readiness for a replacement barcode.
		const ready =
			type === 'stable' ||
			(reportedStable === true && (type === 'added' || previous?.tag.stable !== true)) ||
			(reportedStable !== false &&
				(continuesPresentation ? previous.ready : !previous && type === 'added'));
		const current = continuesPresentation
			? previous
			: { tag, ready, autoReady: false, exclusions: previous?.exclusions ?? new Set<string>() };
		current.tag = tag;
		current.ready = ready;
		// An ordinary update can establish manual readiness, but cannot trigger auto circulation.
		current.autoReady = ready && (automaticTrigger || current.autoReady);
		present.set(tag.id, current);

		// Exclusions last until lift even if an EPC changes barcode or joins another exclusion.
		if ([...present.values()].some((entry) => entry.exclusions.has(identifier)))
			current.exclusions.add(identifier);
		// Even a first unstable sighting counts as presence for retry, without starting a review row.
		return {
			automaticTrigger,
			previous,
			current: (previous || automaticTrigger) && !current.exclusions.size ? current : undefined
		};
	}

	function exclude(identifier: string) {
		for (const observation of present.values()) {
			if (getItemIdentity(observation.tag) === identifier) observation.exclusions.add(identifier);
		}
	}

	function readyTag(presentation?: Presentation) {
		if (presentation?.ready && present.get(presentation.tag.id) === presentation)
			return presentation.tag;
	}

	function retryTag(tag: RFIDData) {
		const current = present.get(tag.id);
		if (current)
			return getItemIdentity(current.tag) === getItemIdentity(tag) ? readyTag(current) : undefined;
		if (!tag.mediaId) return;
		// Some security changes also change the EPC; only retry on a unique decoded match.
		const matches = [...present.values()].filter((entry) => entry.tag.mediaId === tag.mediaId);
		if (matches.length === 1) return readyTag(matches[0]);
	}

	return { observe, exclude, readyTag, retryTag, clear: () => present.clear() };
}
