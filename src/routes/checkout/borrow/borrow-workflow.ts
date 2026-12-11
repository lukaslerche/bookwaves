import { clientLogger } from '#lib/client/logger.js';
import type { LmsActionResult, MediaItem } from '#lib/lms/lms.js';
import { m } from '#lib/paraglide/messages.js';
import type { RFIDData, RFIDEvent, RFIDReader } from '#lib/reader/interface.js';
import { formatReaderOperationError } from '#lib/reader/operation-error-messages.js';
import { classifyReaderOperationError } from '#lib/reader/operation-errors.js';
import {
	getItemIdentity,
	latestSessionItems,
	type SessionItem
} from '#lib/stores/checkout-session.js';
import { createReaderPresentations, type Presentation } from '../reader-presentations.js';

type BorrowReader = Pick<RFIDReader, 'startMonitoring' | 'unsecure'>;
type Outcome = SessionItem & { status: 'success' | 'failed' };
type Lookup = { loading: boolean; mediaItem: MediaItem | null; error?: string };
type Row = {
	key: number;
	rfidData: RFIDData;
	presentation?: Presentation;
	lookup: Lookup;
	lending?: boolean;
	blocked?: string;
	outcome?: Outcome;
	rfidRetrying?: boolean;
};

const reviewing = (row: Row) => !row.outcome && !row.lending && !row.blocked;

export type BorrowView = {
	rows: (Pick<Row, 'key' | 'rfidData' | 'lookup' | 'rfidRetrying'> & {
		status: 'checking' | 'lending' | Outcome['status'];
		message?: string;
		rfidWarning?: string;
		actionReady: boolean;
		canBorrow: boolean;
		canRetrySecurity: boolean;
	})[];
	busy: boolean;
	finishing: boolean;
};

type Options = {
	autoBorrow?: boolean;
	lookup: (barcode: string, refresh: boolean) => PromiseLike<MediaItem | null>;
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
			rows: visibleRows().map((row) => ({
				key: row.key,
				rfidData: row.rfidData,
				status:
					row.outcome?.status ?? (row.blocked ? 'failed' : row.lending ? 'lending' : 'checking'),
				lookup: row.lookup,
				message:
					row.outcome?.message ??
					row.blocked ??
					(row.lending ? m.awaiting_lms_response_message() : undefined),
				actionReady: Boolean(presentations.readyTag(row.presentation)),
				rfidWarning: row.outcome?.rfidWarning,
				rfidRetrying: row.rfidRetrying,
				canBorrow: manual && readyToBorrow(row),
				canRetrySecurity: Boolean(
					reader &&
					row.outcome?.status === 'success' &&
					row.outcome.rfidWarning &&
					!row.rfidRetrying &&
					presentations.retryTag(row.outcome.rfidData)
				)
			})),
			busy: active > 0,
			finishing
		});
	}

	function restore(items: readonly SessionItem[]) {
		for (const item of latestSessionItems(items).reverse()) {
			const key = nextKey++;
			rows.set(key, {
				key,
				rfidData: item.rfidData,
				lookup: { loading: false, mediaItem: item.mediaItem },
				outcome: { ...item, status: item.status === 'success' ? 'success' : 'failed' }
			});
		}
		publish();
	}

	function monitor(nextReader: BorrowReader) {
		if (closed || finishing) return;
		const version = ++monitorVersion;
		unsubscribe?.();
		if (reader && reader !== nextReader) {
			presentations.clear();
			for (const row of rows.values()) {
				if (reviewing(row)) rows.delete(row.key);
			}
		}
		reader = nextReader;
		unsubscribe = nextReader.startMonitoring((event) => {
			if (closed || version !== monitorVersion) return;
			observe(event);
		});
		publish();
	}

	function observe(event: RFIDEvent) {
		const { previous, current, automaticTrigger } = presentations.observe(event);
		const pending =
			previous && visibleRows().find((row) => row.presentation === previous && reviewing(row));
		if (pending && previous !== current) rows.delete(pending.key);
		
		// Handle explicit departure events - if event.type is 'removed' and there was a previous item
		if (event.type === 'removed' && previous) {
			clientLogger.info('Borrow workflow: Item removed from detection area, triggering refresh');
			publish();
		}

		const autoTrigger = !manual && automaticTrigger;
		if (current) {
			if (pending && previous === current) {
				pending.rfidData = current.tag;
				if (autoTrigger) maybeAutoBorrow(pending);
			} else if (!finishing && (manual || autoTrigger) && !alreadyAttempted(current.tag)) {
				const existing =
					!manual &&
					visibleRows().find(
						(row) => getItemIdentity(row.rfidData) === getItemIdentity(current.tag)
					);
				if (existing) {
					existing.rfidData = current.tag;
					existing.presentation = current;
					maybeAutoBorrow(existing);
				} else addRow(current);
			}
		}
		publish();
	}

	function clearSelection(identifier: string) {
		for (const row of rows.values()) {
			if (reviewing(row) && getItemIdentity(row.rfidData) === identifier) rows.delete(row.key);
		}
	}

	function alreadyAttempted(item: RFIDData) {
		return [...rows.values()].some(
			(row) => !reviewing(row) && getItemIdentity(row.rfidData) === getItemIdentity(item)
		);
	}

	function readyToBorrow(row: Row) {
		return Boolean(
			reviewing(row) &&
			!row.lookup.loading &&
			row.lookup.mediaItem &&
			presentations.readyTag(row.presentation) &&
			!alreadyAttempted(row.rfidData)
		);
	}

	function remove(key: number) {
		const row = rows.get(key);
		if (!manual || closed || finishing || !row || !reviewing(row)) return false;
		const identifier = getItemIdentity(row.rfidData);
		presentations.exclude(identifier);
		clearSelection(identifier);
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
				if (!row?.lookup.mediaItem || !readyToBorrow(row) || options.getWarning()) continue;
				await submit(row, row.lookup.mediaItem, selectedReader);
			}
		});
	}

	function addRow(presentation: Presentation) {
		options.onDetection();
		const row: Row = {
			key: nextKey++,
			rfidData: presentation.tag,
			presentation,
			lookup: { loading: true, mediaItem: null }
		};
		rows.set(row.key, row);
		void load(row);
	}

	async function load(row: Row, refresh = false) {
		row.lookup = { loading: true, mediaItem: row.lookup.mediaItem };
		publish();
		let lookup: Lookup;
		try {
			lookup = {
				loading: false,
				mediaItem: await options.lookup(getItemIdentity(row.rfidData), refresh)
			};
		} catch (error) {
			clientLogger.error('Failed to fetch media item:', error);
			lookup = { loading: false, mediaItem: null, error: m.unable_to_load_media_information() };
		}
		if (closed || rows.get(row.key) !== row) return;
		row.lookup = lookup;
		maybeAutoBorrow(row);
		publish();
	}

	function reload(key: number) {
		const row = rows.get(key);
		if (row && !row.lookup.loading && !closed && !finishing) void load(row, true);
	}

	function maybeAutoBorrow(row: Row) {
		const selectedReader = reader;
		if (
			manual ||
			!selectedReader ||
			finishing ||
			!reviewing(row) ||
			!row.presentation?.autoReady ||
			!presentations.readyTag(row.presentation) ||
			row.lookup.loading
		)
			return;

		const warning = options.getWarning();
		const media = row.lookup.mediaItem;
		if (warning) row.blocked = warning;
		else if (media) void process(() => submit(row, media, selectedReader));
		else
			record(row, {
				status: 'failed',
				mediaItem: null,
				message: m.item_not_found_in_lms_message()
			});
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

	async function submit(row: Row, media: MediaItem, selectedReader: BorrowReader) {
		const presentation = row.presentation;
		const tag = presentations.readyTag(presentation);
		if (!tag) return;
		row.lending = true;
		if (manual) clearSelection(getItemIdentity(tag));
		publish();

		let result: LmsActionResult;
		try {
			result = await options.borrow(getItemIdentity(tag));
		} catch (error) {
			clientLogger.error({ err: error }, 'Borrow item call failed');
			result = { ok: false, reason: m.unexpected_error_lending_message() };
		}

		if (!result.ok) {
			const reason =
				localizedMessage(result.reasonKey) ?? result.reason ?? m.lending_failure_message();
			record(row, { status: 'failed', mediaItem: media, message: reason }, tag);
			return;
		}

		const message =
			localizedMessage(result.messageKey) ?? result.message ?? m.successfully_borrowed_message();
		const current = presentations.readyTag(presentation);
		const rfidWarning =
			current && !closed && reader === selectedReader
				? await unsecure(selectedReader, current.id)
				: m.rfid_security_update_warning({ error: m.reader_error_tag_not_detected() });
		record(row, { status: 'success', mediaItem: result.item ?? media, message, rfidWarning }, tag);
	}

	function record(row: Row, result: Omit<Outcome, 'rfidData' | 'timestamp'>, tag = row.rfidData) {
		row.lending = false;
		row.outcome = { ...result, rfidData: tag, timestamp: Date.now() };
		options.onOutcome(row.outcome);
	}

	async function retrySecurity(key: number) {
		const row = rows.get(key);
		const selectedReader = reader;
		const outcome = row?.outcome;
		if (
			closed ||
			finishing ||
			!selectedReader ||
			!row ||
			outcome?.status !== 'success' ||
			!outcome.rfidWarning ||
			row.rfidRetrying ||
			(manual && active)
		)
			return;
		const current = presentations.retryTag(outcome.rfidData);
		if (!current) return;
		await process(async () => {
			row.rfidRetrying = true;
			publish();
			const rfidWarning = await unsecure(selectedReader, current.id);
			row.rfidRetrying = false;
			record(row, { ...outcome, rfidWarning }, outcome.rfidData);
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
