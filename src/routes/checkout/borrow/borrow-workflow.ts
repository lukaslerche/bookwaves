import { clientLogger } from '#lib/client/logger.js';
import type { LmsActionResult, MediaItem } from '#lib/lms/lms.js';
import { m } from '#lib/paraglide/messages.js';
import type { RFIDData, RFIDEvent, RFIDReader } from '#lib/reader/interface.js';
import { formatReaderOperationError } from '#lib/reader/operation-error-messages.js';
import { classifyReaderOperationError } from '#lib/reader/operation-errors.js';
import { getItemIdentity, type SessionItem } from '#lib/stores/checkout-session.js';
import {
	checkoutIdentifier,
	createReaderPresentations,
	type Presentation
} from '../reader-presentations.js';

type BorrowReader = Pick<RFIDReader, 'startMonitoring' | 'unsecure'>;

type Row = {
	key: number;
	rfidData: RFIDData;
	status: 'checking' | 'lending' | 'success' | 'failed';
	autoReady?: boolean;
	presentation?: Presentation;
	lookupPending: boolean;
	lookupResolved: boolean;
	lookupError?: string;
	mediaItem: MediaItem | null;
	message?: string;
	rfidWarning?: string;
	rfidRetrying?: boolean;
	// Can differ from the displayed lookup result, e.g. when the loan returns updated metadata.
	outcome?: SessionItem;
};

export type BorrowView = {
	rows: (Omit<Row, 'outcome' | 'presentation' | 'autoReady'> & {
		actionReady: boolean;
		canBorrow: boolean;
		canRetrySecurity: boolean;
	})[];
	busy: boolean;
	finishing: boolean;
};

type Options = {
	autoBorrow?: boolean;
	lookup: (barcode: string) => PromiseLike<MediaItem | null>;
	borrow: (barcode: string) => PromiseLike<LmsActionResult>;
	getWarning: () => string | null;
	onChange: (view: BorrowView) => void;
	onDetection: () => void;
	onOutcome: (outcome: SessionItem) => void;
	onDone: () => void;
};

/** Owns one Borrow session's observations and submissions; the page supplies reader and LMS boundaries. */
export function createBorrowWorkflow(options: Options) {
	const manual = options.autoBorrow === false;
	const rows = new Map<number, Row>();
	const presentations = createReaderPresentations();
	let nextKey = 0;
	let active = 0;
	let finishing = false;
	let closed = false;
	let reader: BorrowReader | undefined;
	let unsubscribe: (() => void) | undefined;
	let monitorVersion = 0;

	function visibleRows() {
		return [...rows.values()].reverse();
	}

	function publish() {
		if (closed) return;
		options.onChange({
			rows: visibleRows().map((row) => {
				const { outcome, presentation, autoReady, ...snapshot } = row;
				return {
					...snapshot,
					actionReady: presentation?.ready ?? autoReady ?? false,
					canBorrow: manual && readyToBorrow(row),
					canRetrySecurity: Boolean(
						reader &&
						row.rfidWarning &&
						!row.rfidRetrying &&
						(!manual || presentations.retryTag(outcome?.rfidData ?? row.rfidData))
					)
				};
			}),
			busy: active > 0,
			finishing
		});
	}

	function restore(items: readonly SessionItem[]) {
		const seen = new Set<string>();
		const unique = items.filter((item) => {
			const identity = getItemIdentity(item.rfidData);
			if (seen.has(identity)) return false;
			seen.add(identity);
			return true;
		});
		for (const item of unique.reverse()) {
			const key = nextKey++;
			rows.set(key, {
				key,
				rfidData: item.rfidData,
				mediaItem: item.mediaItem,
				lookupPending: false,
				lookupResolved: true,
				autoReady: true,
				status: item.status === 'success' ? 'success' : 'failed',
				message: item.message,
				rfidWarning: item.rfidWarning,
				outcome: item
			});
		}
		publish();
	}

	function monitor(nextReader: BorrowReader) {
		if (closed || finishing) return;
		const version = ++monitorVersion;
		unsubscribe?.();
		if (reader && reader !== nextReader && manual) {
			presentations.clear();
			for (const row of rows.values()) {
				if (row.status === 'checking') rows.delete(row.key);
			}
		}
		reader = nextReader;
		unsubscribe = nextReader.startMonitoring((event) => {
			if (closed || version !== monitorVersion) return;
			if (manual) observeManual(event);
			else observeAutomatic(event);
		});
		publish();
	}

	function observeAutomatic(event: RFIDEvent) {
		if (finishing || (event.type !== 'added' && event.type !== 'stable')) return;
		const item = event.item;
		const ready = event.type === 'stable' || item.stable !== false;
		const row = visibleRows().find(
			(row) => getItemIdentity(row.rfidData) === getItemIdentity(item)
		);
		if (row) {
			row.rfidData = item;
			row.autoReady ||= ready;
			maybeAutoBorrow(row);
			publish();
			return;
		}
		addRow(item, { autoReady: ready });
	}

	function observeManual(event: RFIDEvent) {
		const change = presentations.observe(event);
		if (!change) return;
		const { previous, current } = change;
		const pending =
			previous &&
			visibleRows().find((row) => row.presentation === previous && row.status === 'checking');
		if (pending && previous !== current) rows.delete(pending.key);
		if (current) {
			if (pending && previous === current) pending.rfidData = current.tag;
			else if (!finishing && !alreadyAttempted(current.tag))
				addRow(current.tag, { presentation: current });
		}
		publish();
	}

	function clearSelection(barcode: string) {
		for (const row of rows.values()) {
			if (row.status === 'checking' && checkoutIdentifier(row.rfidData) === barcode)
				rows.delete(row.key);
		}
	}

	function alreadyAttempted(item: RFIDData) {
		return [...rows.values()].some(
			(row) =>
				row.status !== 'checking' && checkoutIdentifier(row.rfidData) === checkoutIdentifier(item)
		);
	}

	function readyToBorrow(row: Row) {
		return Boolean(
			row.status === 'checking' &&
			!row.lookupPending &&
			row.mediaItem &&
			presentations.readyTag(row.presentation) &&
			!alreadyAttempted(row.rfidData)
		);
	}

	function remove(key: number) {
		const row = rows.get(key);
		if (!manual || closed || finishing || row?.status !== 'checking') return false;
		const barcode = checkoutIdentifier(row.rfidData);
		presentations.exclude(barcode);
		clearSelection(barcode);
		publish();
		return true;
	}

	async function borrowOne(key: number) {
		await borrowSelection([key]);
	}

	async function borrowAll() {
		await borrowSelection(
			visibleRows()
				.filter(readyToBorrow)
				.map((row) => row.key)
		);
	}

	async function borrowSelection(keys: number[]) {
		const selectedReader = reader;
		if (!manual || closed || finishing || active || !selectedReader || keys.length === 0) return;
		await process(async () => {
			for (const key of keys) {
				if (closed || selectedReader !== reader) break;
				const row = rows.get(key);
				if (!row?.mediaItem || !readyToBorrow(row) || options.getWarning()) continue;
				await submit(row, row.rfidData, row.mediaItem, selectedReader);
			}
		});
	}

	function addRow(item: RFIDData, state: Pick<Row, 'autoReady' | 'presentation'>) {
		options.onDetection();
		const key = nextKey++;
		const row: Row = {
			key,
			rfidData: item,
			status: 'checking',
			...state,
			lookupPending: false,
			lookupResolved: false,
			mediaItem: null
		};
		rows.set(key, row);
		void reload(key);
	}

	async function load(row: Row, barcode: string) {
		row.lookupPending = true;
		row.lookupError = undefined;
		publish();
		try {
			row.mediaItem = await options.lookup(barcode);
		} catch (error) {
			clientLogger.error('Failed to fetch media item:', error);
			row.mediaItem = null;
			row.lookupError = m.unable_to_load_media_information();
		} finally {
			row.lookupPending = false;
			row.lookupResolved = true;
		}
	}

	async function reload(key: number) {
		const row = rows.get(key);
		if (!row || row.lookupPending || closed || finishing) return;
		await load(row, checkoutIdentifier(row.rfidData));
		if (closed || rows.get(key) !== row) return;
		maybeAutoBorrow(row);
		publish();
	}

	function maybeAutoBorrow(row: Row) {
		if (
			manual ||
			closed ||
			finishing ||
			row.status !== 'checking' ||
			!row.autoReady ||
			row.lookupPending ||
			!row.lookupResolved
		)
			return;

		const warning = options.getWarning();
		if (warning) {
			row.status = 'failed';
			row.message = warning;
		} else if (!row.mediaItem) {
			record(row, 'failed', m.item_not_found_in_lms_message(), null);
		} else {
			const selectedReader = reader;
			const tag = row.rfidData;
			const media = row.mediaItem;
			void process(() => submit(row, tag, media, selectedReader));
		}
	}

	async function process(work: () => Promise<void>) {
		active++;
		try {
			await work();
		} finally {
			active--;
			publish();
			maybeFinish();
		}
	}

	async function submit(row: Row, tag: RFIDData, media: MediaItem, selectedReader?: BorrowReader) {
		row.status = 'lending';
		row.message = m.awaiting_lms_response_message();
		if (manual) clearSelection(checkoutIdentifier(tag));
		publish();

		let result: LmsActionResult;
		try {
			result = await options.borrow(checkoutIdentifier(tag));
		} catch (error) {
			clientLogger.error({ err: error }, 'Borrow item call failed');
			result = { ok: false, reason: m.unexpected_error_lending_message() };
		}

		if (!result.ok) {
			const reason =
				localizedMessage(result.reasonKey) ?? result.reason ?? m.lending_failure_message();
			record(row, 'failed', reason, media, tag);
			return;
		}

		const message =
			localizedMessage(result.messageKey) ?? result.message ?? m.successfully_borrowed_message();
		if (selectedReader) {
			const current = manual ? presentations.readyTag(row.presentation) : row.rfidData;
			row.rfidWarning =
				current && !closed && reader === selectedReader
					? await unsecure(selectedReader, current.id)
					: m.rfid_security_update_warning({ error: m.reader_error_tag_not_detected() });
		}
		record(row, 'success', message, result.item ?? media, tag);
		// Display refresh is not part of the loan or its RFID operation.
		void reload(row.key);
	}

	function record(
		row: Row,
		status: 'success' | 'failed',
		message: string,
		mediaItem: MediaItem | null,
		tag = row.rfidData
	) {
		row.status = status;
		row.message = message;
		row.outcome = {
			rfidData: tag,
			mediaItem,
			timestamp: Date.now(),
			status,
			message,
			rfidWarning: row.rfidWarning
		};
		options.onOutcome(row.outcome);
	}

	async function retrySecurity(key: number) {
		const row = rows.get(key);
		const selectedReader = reader;
		if (
			closed ||
			finishing ||
			!selectedReader ||
			!row ||
			row.status !== 'success' ||
			!row.rfidWarning ||
			row.rfidRetrying
		)
			return;
		const current = manual
			? presentations.retryTag(row.outcome?.rfidData ?? row.rfidData)
			: row.rfidData;
		if (!current || (manual && active)) return;
		await process(async () => {
			row.rfidRetrying = true;
			row.rfidWarning = undefined;
			publish();
			row.rfidWarning = await unsecure(selectedReader, current.id);
			row.rfidRetrying = false;
			record(
				row,
				'success',
				row.message ?? m.successfully_borrowed_message(),
				row.outcome?.mediaItem ?? row.mediaItem
			);
		});
	}

	function finish() {
		if (closed || finishing) return;
		finishing = true;
		publish();
		maybeFinish();
	}

	function maybeFinish() {
		if (!closed && finishing && active === 0) {
			dispose();
			options.onDone();
		}
	}

	function dispose() {
		closed = true;
		unsubscribe?.();
		unsubscribe = undefined;
		reader = undefined;
	}

	return { restore, monitor, reload, borrowOne, borrowAll, remove, retrySecurity, finish, dispose };
}

function localizedMessage(key?: string) {
	return key ? (m as unknown as Record<string, () => string>)[key]?.() : undefined;
}

async function unsecure(reader: BorrowReader, epc: string): Promise<string | undefined> {
	try {
		const result = await reader.unsecure(epc);
		if (result.success) return;
		throw new Error(result.message ?? m.unknown_error());
	} catch (error) {
		clientLogger.error({ err: error }, 'Failed to unsecure item after borrow');
		return m.rfid_security_update_warning({
			error: formatReaderOperationError(classifyReaderOperationError('unsecure', error))
		});
	}
}
