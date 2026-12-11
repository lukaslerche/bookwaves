import type { MediaItem } from '#lib/lms/lms.js';
import type { RFIDData, RFIDReader } from '#lib/reader/interface.js';

// Documented BookWaves Feig UHF formats with both secure and unsecure support.
const legacyFormats = new Set([
	'DE290',
	'CD290',
	'DE386',
	'DELAN1',
	'DE385',
	'BR',
	// Feig also reports its implementation names. BookWavesTag covers DE385/DE386/DELAN1.
	'DE290Tag',
	'BRTag',
	'BookWavesTag'
]);
const evidenceLifetimeMs = 30_000;
const epcHandoffMs = 1_000;

type ReaderOrigin = {
	middlewareId: string | null;
	readerId: string | null;
	middlewareType?: string;
};
type SyncOutcome = 'synced' | 'rejected' | 'failed' | 'unconfirmed';
type SecurityStatus =
	'checking' | 'match' | 'mismatch' | 'unknown' | 'syncing' | 'not-ready' | SyncOutcome;
type NotificationWriter = {
	isNotificationReady: () => Promise<boolean>;
	writeNotificationSecurity: (
		epc: string,
		secured: boolean
	) => Promise<{ success?: boolean; epc?: string; tagType?: string; secured?: boolean }>;
};
type SecurityState = 'secured' | 'unsecured';
type Discrepancy = ReaderOrigin & {
	observed: SecurityState;
	expected: SecurityState;
	outcome: 'observed-only' | SyncOutcome;
};

export type BookInfoRow = {
	key: number | string;
	item: RFIDData;
	lookup?: { mediaItem: MediaItem | null; loading: boolean; reload: () => void };
	securityStatus?: SecurityStatus;
};

type Presence = {
	key: number;
	item: RFIDData;
	mediaItem: MediaItem | null;
	loading: boolean;
	evidenceUntil: number;
	expiry?: ReturnType<typeof setTimeout>;
	logged: Set<SecurityState>;
	preflight?: 'syncing' | 'not-ready';
};

type Attempt = {
	target: RFIDData;
	expected: boolean;
	removed: Set<string>;
	replacementEpc?: string;
	handoff?: { row: Presence; timeout: ReturnType<typeof setTimeout> };
	interrupted?: true;
	status: 'syncing' | SyncOutcome;
};

const securityState = (secured: boolean): SecurityState => (secured ? 'secured' : 'unsecured');

function expectedSecurity(mediaItem: MediaItem | null, barcode?: string) {
	if (!barcode || mediaItem?.barcode !== barcode) return undefined;
	if (mediaItem.loanEvidence === 'on-loan') return false;
	if (mediaItem.loanEvidence === 'not-on-loan') return true;
}

const sameIdentity = (a: RFIDData, b: RFIDData) =>
	a.mediaId === b.mediaId && a.tagType === b.tagType;

export function monitorBookInfo({
	reader,
	mode,
	origin,
	alma,
	lookup,
	onChange,
	onDiscrepancy,
	isCurrent = () => true
}: {
	reader: Pick<RFIDReader, 'startMonitoring'> & Partial<NotificationWriter>;
	mode: 'off' | 'observe' | 'sync';
	origin: ReaderOrigin;
	alma: boolean;
	lookup: (barcode: string, includeLoanEvidence: boolean) => PromiseLike<MediaItem | null>;
	onChange: (rows: BookInfoRow[]) => void;
	onDiscrepancy: (discrepancy: Discrepancy) => void;
	isCurrent?: () => boolean;
}) {
	if (mode === 'off') {
		let items: RFIDData[] = [];
		const stop = reader.startMonitoring(({ type, item }) => {
			if (type === 'added') items = [item, ...items.filter((other) => other.id !== item.id)];
			else if (type === 'removed') items = items.filter((other) => other.id !== item.id);
			else items = items.map((other) => (other.id === item.id ? item : other));
			onChange(items.map((item) => ({ key: item.id, item })));
		});
		return { stop, refresh: () => {} };
	}

	const present = new Map<string, Presence>();
	const attempts = new Set<Attempt>();
	let writing = false;
	const { middlewareId, readerId, middlewareType } = origin;
	const supportsObservation = alma && middlewareId && readerId && middlewareType === 'feig';
	let nextKey = 0;
	let stopped = false;

	function canCompare(item: RFIDData) {
		return Boolean(
			supportsObservation && item.mediaId?.trim() && legacyFormats.has(item.tagType ?? '')
		);
	}

	function comparisonAvailable(row: Presence) {
		const { item } = row;
		return (
			canCompare(item) &&
			item.stable !== false &&
			typeof item.rawSecured === 'boolean' &&
			Date.now() < row.evidenceUntil &&
			![...present.values()].some((other) => other !== row && other.item.mediaId === item.mediaId)
		);
	}

	function report(expected: SecurityState, outcome: Discrepancy['outcome']) {
		onDiscrepancy({
			middlewareId,
			readerId,
			middlewareType,
			observed: expected === 'secured' ? 'unsecured' : 'secured',
			expected,
			outcome
		});
	}

	function attemptFor(epc: string) {
		return [...attempts].find(
			({ target, removed, replacementEpc }) =>
				epc === replacementEpc || (epc === target.id && !removed.has(epc))
		);
	}

	function forgetRow(epc: string) {
		const row = present.get(epc);
		clearTimeout(row?.expiry);
		present.delete(epc);
		return row;
	}

	function clearHandoff(attempt: Attempt) {
		clearTimeout(attempt.handoff?.timeout);
		attempt.handoff = undefined;
	}

	function endAttempt(attempt: Attempt) {
		clearHandoff(attempt);
		attempts.delete(attempt);
	}

	function updateAttempt(attempt: Attempt, row: Presence) {
		const { item } = row;
		if (!sameIdentity(attempt.target, item)) return;
		if (attempt.replacementEpc) {
			if (item.id !== attempt.replacementEpc) return;
			// Only the receipt can tie two EPCs to the same write and card.
			const oldEpc = attempt.target.id;
			const oldRow = attempt.removed.has(oldEpc) ? attempt.handoff?.row : forgetRow(oldEpc);
			attempt.removed.add(oldEpc);
			clearHandoff(attempt);
			if (oldRow && sameIdentity(attempt.target, oldRow.item)) {
				row.key = oldRow.key;
				if (!row.mediaItem && oldRow.mediaItem) {
					row.mediaItem = oldRow.mediaItem;
					row.loading = false;
					row.evidenceUntil = 0;
				}
			}
		}
		if (
			attempt.status === 'synced' &&
			typeof item.rawSecured === 'boolean' &&
			item.rawSecured !== attempt.expected
		) {
			attempt.status = 'unconfirmed';
			report(securityState(attempt.expected), attempt.status);
		}
	}

	function statusAndReport(row: Presence): SecurityStatus {
		const { item, mediaItem } = row;
		const attempt = attemptFor(item.id);
		if (attempt && sameIdentity(attempt.target, item))
			return attempt.interrupted ? 'unconfirmed' : attempt.status;
		if (row.preflight === 'syncing') return 'syncing';
		if (!comparisonAvailable(row)) return 'unknown';
		if (row.loading) return 'checking';
		const expected = expectedSecurity(mediaItem, item.mediaId);
		if (expected === undefined) return 'unknown';
		if (item.rawSecured === expected) return 'match';
		const state = securityState(expected);
		if (!row.logged.has(state)) {
			row.logged.add(state);
			report(state, 'observed-only');
		}
		return row.preflight ?? 'mismatch';
	}

	function publish() {
		if (stopped) return;
		const waiting = [...attempts].flatMap(({ handoff }) => (handoff ? [handoff.row] : []));
		onChange(
			[...present.values(), ...waiting]
				.sort((a, b) => b.key - a.key)
				.map((row) => {
					const live = present.get(row.item.id) === row;
					return {
						key: row.key,
						item: live ? row.item : { ...row.item, stable: false, rawSecured: undefined },
						lookup: {
							mediaItem: row.mediaItem,
							loading: row.loading,
							reload: () => {
								if (present.get(row.item.id) === row && !row.loading && !row.mediaItem)
									void load(row);
							}
						},
						securityStatus: live ? statusAndReport(row) : 'syncing'
					};
				})
		);
	}

	function canSync(row: Presence, expected: boolean) {
		return (
			!stopped &&
			isCurrent() &&
			present.get(row.item.id) === row &&
			Boolean(row.item.id && row.item.stable === true) &&
			comparisonAvailable(row) &&
			row.item.rawSecured !== expected &&
			!attemptFor(row.item.id)
		);
	}

	function syncNext() {
		if (
			mode !== 'sync' ||
			writing ||
			!reader.isNotificationReady ||
			!reader.writeNotificationSecurity
		)
			return;
		for (const row of present.values()) {
			const expected = expectedSecurity(row.mediaItem, row.item.mediaId);
			if (expected !== undefined && !row.preflight && canSync(row, expected)) {
				void reconcile(row, expected);
				return;
			}
		}
	}

	async function reconcile(row: Presence, expected: boolean) {
		const target = row.item;
		if (!target.mediaId || !reader.isNotificationReady || !reader.writeNotificationSecurity) return;
		writing = true;
		row.preflight = 'syncing';
		publish();
		let attempt: Attempt | undefined;
		let outcome: SyncOutcome = 'unconfirmed';
		try {
			// The display lookup is not authorization for a later write.
			const expires = Date.now() + evidenceLifetimeMs;
			const fresh = await lookup(target.mediaId, true);
			if (present.get(target.id) !== row) return;
			if (fresh?.barcode === target.mediaId) row.mediaItem = fresh;
			else row.evidenceUntil = 0;
			if (expectedSecurity(fresh, target.mediaId) !== expected || !canSync(row, expected)) return;
			if (!(await reader.isNotificationReady()) || Date.now() >= expires || !canSync(row, expected))
				return;

			// No await between the final check and dispatch to the originating notification reader.
			attempt = { target, expected, removed: new Set(), status: 'syncing' };
			attempts.add(attempt);
			const result = await reader.writeNotificationSecurity(target.id, expected);
			if (result.success === false) outcome = 'rejected';
			else if (
				result.success === true &&
				result.epc?.trim() &&
				result.tagType === target.tagType &&
				!attempt.removed.has(result.epc) &&
				(!attempt.removed.has(target.id) || !present.has(target.id)) &&
				isCurrent()
			) {
				// A receipt can identify a rewritten EPC without confirming its security state.
				if (result.epc !== target.id) attempt.replacementEpc = result.epc;
				if (result.secured === expected) outcome = 'synced';
			}
		} catch {
			if (!attempt) row.evidenceUntil = 0;
			outcome = 'failed';
		} finally {
			row.preflight = attempt ? undefined : 'not-ready';
			if (attempt && attempts.has(attempt) && attempt.status === 'syncing') {
				if (attempt.removed.has(target.id) && !attempt.replacementEpc) endAttempt(attempt);
				else {
					attempt.status = !attempt.interrupted && isCurrent() ? outcome : 'unconfirmed';
					if (!attempt.interrupted) report(securityState(expected), attempt.status);
					const replacement = attempt.replacementEpc && present.get(attempt.replacementEpc);
					if (replacement) updateAttempt(attempt, replacement);
				}
			}
			writing = false;
			publish();
			syncNext();
		}
	}

	async function load(row: Presence) {
		const { item } = row;
		const includeLoanEvidence = canCompare(item);
		row.loading = true;
		if (includeLoanEvidence) {
			row.evidenceUntil = Date.now() + evidenceLifetimeMs;
			clearTimeout(row.expiry);
			row.expiry = setTimeout(publish, evidenceLifetimeMs);
		}
		publish();

		let mediaItem: MediaItem | null;
		try {
			mediaItem = await lookup(item.mediaId || item.id, includeLoanEvidence);
		} catch {
			mediaItem = null;
		}
		if (present.get(item.id) !== row) return;
		// A failed refresh must not replace metadata already carried into this card.
		row.mediaItem = mediaItem ?? row.mediaItem;
		row.loading = false;
		publish();
		syncNext();
	}

	function clearPresence() {
		for (const row of present.values()) clearTimeout(row.expiry);
		present.clear();
	}

	const unsubscribe = reader.startMonitoring(
		({ type, item }) => {
			if (stopped) return;
			const previous = present.get(item.id);
			const attempt = attemptFor(item.id);
			if (type === 'removed') {
				const removed = forgetRow(item.id);
				if (
					removed &&
					attempt?.target.id === item.id &&
					sameIdentity(attempt.target, removed.item) &&
					(attempt.status === 'syncing' || attempt.replacementEpc)
				) {
					// Keep the card briefly, but never count it as physically present.
					attempt.handoff = {
						row: removed,
						timeout: setTimeout(() => {
							clearHandoff(attempt);
							publish();
						}, epcHandoffMs)
					};
				}
				for (const attempt of attempts) {
					if (attempt.status === 'syncing' || attempt.target.id === item.id)
						attempt.removed.add(item.id);
					if (
						item.id === attempt.replacementEpc ||
						(item.id === attempt.target.id &&
							!attempt.replacementEpc &&
							attempt.status !== 'syncing')
					)
						endAttempt(attempt);
				}
				publish();
				syncNext();
				return;
			}
			if (!previous && type !== 'added' && type !== 'stable') return;

			// Late reports for the retired EPC must not recreate its row during the same presence.
			if (
				[...attempts].some(
					(entry) =>
						entry.replacementEpc &&
						entry.removed.has(item.id) &&
						entry.target.id === item.id &&
						sameIdentity(entry.target, item)
				)
			)
				return;
			for (const entry of attempts) {
				if (entry.handoff && entry.target.id === item.id) clearHandoff(entry);
			}
			const continuesPresence = previous && sameIdentity(previous.item, item);
			const stable =
				type === 'unstable'
					? false
					: type === 'stable'
						? true
						: (item.stable ?? (continuesPresence ? previous.item.stable : undefined));
			const tag = { ...item, stable };
			if (continuesPresence) {
				previous.item = tag;
				if (attempt) updateAttempt(attempt, previous);
				publish();
				syncNext();
				return;
			}

			clearTimeout(previous?.expiry);
			const row: Presence = {
				key: ++nextKey,
				item: tag,
				mediaItem: null,
				loading: true,
				evidenceUntil: 0,
				logged: new Set()
			};
			present.set(item.id, row);
			if (attempt) updateAttempt(attempt, row);
			if (row.mediaItem) publish();
			else void load(row);
		},
		() => {
			if (stopped) return;
			// Drop live evidence, but keep attempted rows and outcomes until there is evidence of a lift.
			for (const [epc, row] of present) {
				clearTimeout(row.expiry);
				if (attemptFor(epc))
					present.set(epc, {
						...row,
						item: { ...row.item, stable: false, rawSecured: undefined },
						loading: false,
						evidenceUntil: 0,
						expiry: undefined,
						preflight: undefined
					});
				else present.delete(epc);
			}
			for (const attempt of attempts) {
				clearHandoff(attempt);
				if (attempt.status !== 'syncing' || attempt.interrupted) continue;
				// Only use a late receipt to identify a replacement EPC, never to claim success.
				attempt.interrupted = true;
				report(securityState(attempt.expected), 'unconfirmed');
			}
			publish();
		}
	);

	return {
		stop() {
			stopped = true;
			clearPresence();
			for (const attempt of attempts) endAttempt(attempt);
			unsubscribe();
		},
		refresh() {
			// A Checkout Profile change refreshes metadata, not physical presence or write holds.
			for (const attempt of attempts) clearHandoff(attempt);
			if (!present.size) publish();
			for (const [epc, row] of present) {
				clearTimeout(row.expiry);
				const refreshed: Presence = {
					...row,
					mediaItem: null,
					evidenceUntil: 0,
					expiry: undefined,
					preflight: row.preflight === 'not-ready' ? row.preflight : undefined
				};
				present.set(epc, refreshed);
				void load(refreshed);
			}
		}
	};
}
