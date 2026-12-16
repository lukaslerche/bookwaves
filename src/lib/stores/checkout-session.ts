import { browser } from '$app/env';
import type { RFIDData } from '#lib/reader/interface.js';
import type { LmsReturnDirective, MediaItem } from '#lib/lms/lms.js';

export type SessionItemType = 'borrow' | 'return';

export type SessionItem = {
	rfidData: RFIDData;
	mediaItem: MediaItem | null;
	directive?: LmsReturnDirective | null;
	timestamp: number;
	status: 'success' | 'failed' | 'unavailable' | 'not-borrowed';
	message: string;
	returnWithoutLoan?: boolean;
	rfidWarning?: string;
};

export type CheckoutSession = {
	type: SessionItemType;
	items: SessionItem[];
	startedAt: number;
};

/** The Checkout item identifier: a non-empty barcode, or the EPC for a legacy tag. */
export function getItemIdentity(item: RFIDData): string {
	return item.mediaId || item.id;
}

/** Collapse older stored identities that now resolve to the same Checkout item identifier. */
export function latestSessionItems(items: readonly SessionItem[]): SessionItem[] {
	const byIdentity = new Map<string, SessionItem>();
	for (const item of items) {
		const identity = getItemIdentity(item.rfidData);
		const previous = byIdentity.get(identity);
		if (!previous || previous.timestamp <= item.timestamp) byIdentity.set(identity, item);
	}
	return [...byIdentity.values()];
}

const STORAGE_KEY = 'checkout-session';

export function getCheckoutSession(): CheckoutSession | null {
	if (!browser) return null;

	const stored = localStorage.getItem(STORAGE_KEY);
	if (!stored) return null;

	try {
		const session: CheckoutSession | null = JSON.parse(stored);
		return session && { ...session, items: latestSessionItems(session.items) };
	} catch {
		return null;
	}
}

export function startCheckoutSession(type: SessionItemType): CheckoutSession {
	const session: CheckoutSession = {
		type,
		items: [],
		startedAt: Date.now()
	};

	if (browser) {
		localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
	}

	return session;
}

export function addSessionItem(item: SessionItem): CheckoutSession | null {
	if (!browser) return null;

	const session = getCheckoutSession();
	if (!session) return null;

	const identity = getItemIdentity(item.rfidData);

	// Check if item already exists (by stable identity)
	const existingIndex = session.items.findIndex((i) => getItemIdentity(i.rfidData) === identity);

	if (existingIndex >= 0) {
		// Update existing item
		session.items[existingIndex] = item;
	} else {
		// Add new item
		session.items.push(item);
	}

	localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
	return session;
}

export function clearCheckoutSession(): void {
	if (!browser) return;
	localStorage.removeItem(STORAGE_KEY);
}

export function isItemInSession(rfidId: string): boolean {
	const session = getCheckoutSession();
	if (!session) return false;

	return session.items.some((item) => getItemIdentity(item.rfidData) === rfidId);
}
