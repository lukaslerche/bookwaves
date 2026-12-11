import type { RFIDData, RFIDEvent } from '#lib/reader/interface.js';

// Both circulations use the decoded media ID, or the EPC for legacy readers.
export const checkoutIdentifier = (tag: RFIDData) => tag.mediaId || tag.id;

type Observation = { tag: RFIDData; ready: boolean; exclusions: Set<string> };
export type Presentation = Readonly<Pick<Observation, 'tag' | 'ready'>>;

type Change = {
	previous?: Presentation;
	/** The current presentation, if it can appear in the review list. */
	current?: Presentation;
};

/** Tracks continuous RFID presence for one reader in manual Checkout. */
export function createReaderPresentations() {
	const present = new Map<string, Observation>();

	function observe({ type, item }: RFIDEvent): Change | undefined {
		const previous = present.get(item.id);
		if (type === 'removed') {
			present.delete(item.id);
			return { previous };
		}
		if (!previous && type !== 'added' && type !== 'stable') return;

		// A reader can mutate the same object before it emits the next event.
		const tag = { ...item };
		const barcode = checkoutIdentifier(tag);
		const sameIdentity = previous && checkoutIdentifier(previous.tag) === barcode;
		const ready =
			type === 'stable' ||
			(type !== 'unstable' && (tag.stable ?? (sameIdentity ? previous.ready : type === 'added')));
		// A new barcode on the same EPC is a different presentation. It cannot inherit readiness.
		const current = sameIdentity
			? previous
			: { tag, ready, exclusions: previous?.exclusions ?? new Set<string>() };
		current.tag = tag;
		current.ready = ready;
		present.set(tag.id, current);

		// Exclusions last until lift even if an EPC changes barcode or joins another exclusion.
		if ([...present.values()].some((entry) => entry.exclusions.has(barcode)))
			current.exclusions.add(barcode);
		return { previous, current: current.exclusions.size ? undefined : current };
	}

	function exclude(barcode: string) {
		for (const observation of present.values()) {
			if (checkoutIdentifier(observation.tag) === barcode) observation.exclusions.add(barcode);
		}
	}

	function readyTag(presentation?: Presentation) {
		if (presentation?.ready && present.get(presentation.tag.id) === presentation)
			return presentation.tag;
	}

	function retryTag(tag: RFIDData) {
		const current = present.get(tag.id);
		if (current)
			return checkoutIdentifier(current.tag) === checkoutIdentifier(tag)
				? readyTag(current)
				: undefined;
		if (!tag.mediaId) return;
		// Some security changes also change the EPC; only retry on a unique decoded match.
		const matches = [...present.values()].filter((entry) => entry.tag.mediaId === tag.mediaId);
		if (matches.length === 1) return readyTag(matches[0]);
	}

	return { observe, exclude, readyTag, retryTag, clear: () => present.clear() };
}
