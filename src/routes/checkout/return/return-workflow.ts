import { clientLogger } from '#lib/client/logger.js';
import type { CheckoutContext, LmsActionResult, MediaItem } from '#lib/lms/lms.js';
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

type ReturnReader = Pick<RFIDReader, 'startMonitoring' | 'secure'>;
type TerminalContext = Pick<CheckoutContext, 'checkoutProfileId'>;
type Outcome = SessionItem & { status: 'success' | 'failed' };
type Lookup = { loading: boolean; mediaItem: MediaItem | null; error?: string };
type Row = {
	key: number;
	tag: RFIDData;
	context?: TerminalContext;
	lookup: Lookup;
	presentation?: Presentation;
	autoReady?: boolean;
	returning?: boolean;
	blocked?: string;
	outcome?: Outcome;
	retrying?: boolean;
};

export type ReturnView = {
	rows: (Pick<Row, 'key' | 'tag' | 'lookup' | 'retrying'> & {
		status: 'checking' | 'returning' | 'success' | 'failed';
		message: string;
		directive?: SessionItem['directive'];
		rfidWarning?: string;
		canReturn: boolean;
		canRetry: boolean;
		checkoutProfileId?: string;
	})[];
	busy: boolean;
	finishing: boolean;
};

type Options = {
	autoReturn?: boolean;
	getContext: () => TerminalContext | undefined;
	getWarning: () => string | null;
	lookup: (barcode: string, context?: TerminalContext) => Promise<MediaItem | null>;
	submit: (barcode: string, context?: TerminalContext) => Promise<LmsActionResult>;
	onChange: (view: ReturnView) => void;
	onDetection: () => void;
	onOutcome: (outcome: SessionItem) => void;
	onDone: () => void;
};

const localized = (key?: string) =>
	key ? (m as unknown as Record<string, () => string>)[key]?.() : undefined;
const reviewing = (row: Row) => !row.outcome && !row.returning && !row.blocked;

export function createReturnWorkflow(options: Options) {
	const manual = options.autoReturn === false;
	const rows = new Map<number, Row>();
	const presentations = createReaderPresentations();
	let nextKey = 0;
	let reader: ReturnReader | undefined;
	let stop: (() => void) | undefined;
	let active = 0;
	let finishing = false;
	let closed = false;

	function orderedRows() {
		return [...rows.values()].reverse();
	}

	function publish() {
		options.onChange({
			busy: active > 0,
			finishing,
			rows: orderedRows().map((row) => ({
				key: row.key,
				tag: row.tag,
				lookup: row.lookup,
				status:
					row.outcome?.status ??
					(row.blocked ? 'failed' : row.returning ? 'returning' : 'checking'),
				message: rowMessage(row),
				directive: row.outcome?.directive,
				rfidWarning: row.outcome?.rfidWarning,
				retrying: row.retrying,
				canReturn: manual && readyToReturn(row),
				canRetry: Boolean(row.outcome?.rfidWarning && retryTag(row)),
				checkoutProfileId: row.context?.checkoutProfileId
			}))
		});
	}

	function rowMessage(row: Row) {
		if (row.outcome) return row.outcome.message;
		if (row.blocked) return row.blocked;
		if (row.returning) return m.awaiting_lms_response_message();
		if (manual) {
			if (row.lookup.loading) return m.preparing_to_return_message();
			if (!row.lookup.mediaItem) return row.lookup.error ?? m.item_not_found_in_lms_message();
			if (row.presentation?.ready) return m.ready_to_return();
		}
		return row.autoReady ? m.preparing_to_return_message() : m.waiting_for_stable_signal_message();
	}

	function monitor(nextReader: ReturnReader) {
		if (reader || closed) return;
		reader = nextReader;
		stop = nextReader.startMonitoring((event) => {
			if (closed) return;
			if (manual) observeManual(event);
			else observeAutomatic({ type: event.type, item: { ...event.item } });
		});
		publish();
	}

	function observeAutomatic({ type, item }: RFIDEvent) {
		if (closed || finishing || (type !== 'added' && type !== 'stable')) return;
		const ready = type === 'stable' || item.stable !== false;
		const row = orderedRows().find((row) => getItemIdentity(row.tag) === getItemIdentity(item));
		if (!row || (reviewing(row) && !sameTerminal(row))) {
			if (row) rows.delete(row.key);
			addRow(item, { autoReady: ready });
			return;
		}
		row.tag = item;
		row.autoReady ||= ready;
		maybeAutoReturn(row);
		publish();
	}

	function observeManual(event: RFIDEvent) {
		const change = presentations.observe(event);
		if (!change) return;
		const { previous, current } = change;
		const row =
			previous && orderedRows().find((row) => row.presentation === previous && reviewing(row));
		if (row && previous !== current) rows.delete(row.key);
		if (current) {
			if (row && previous === current) row.tag = current.tag;
			else if (!finishing && !attempted(checkoutIdentifier(current.tag)))
				addRow(current.tag, { presentation: current });
		}
		publish();
	}

	function retryTag(row: Row) {
		return manual ? presentations.retryTag(row.outcome?.rfidData ?? row.tag) : row.tag;
	}

	function attempted(barcode: string) {
		return orderedRows().some(
			(row) => !reviewing(row) && checkoutIdentifier(row.outcome?.rfidData ?? row.tag) === barcode
		);
	}

	function sameTerminal(row: Row) {
		return row.context?.checkoutProfileId === options.getContext()?.checkoutProfileId;
	}

	function readyToReturn(row: Row) {
		return Boolean(
			reviewing(row) &&
			!row.lookup.loading &&
			row.lookup.mediaItem &&
			presentations.readyTag(row.presentation) &&
			sameTerminal(row) &&
			!options.getWarning() &&
			!attempted(checkoutIdentifier(row.tag))
		);
	}

	function clearReviewRows(barcode: string) {
		for (const row of rows.values()) {
			if (reviewing(row) && checkoutIdentifier(row.tag) === barcode) rows.delete(row.key);
		}
	}

	function remove(key: number) {
		const row = rows.get(key);
		if (!manual || closed || finishing || !row || !reviewing(row)) return false;
		const barcode = checkoutIdentifier(row.tag);
		presentations.exclude(barcode);
		clearReviewRows(barcode);
		publish();
		return true;
	}

	function returnOne(key: number) {
		return returnSelection([key]);
	}

	function returnAll() {
		return returnSelection(
			orderedRows()
				.filter(readyToReturn)
				.map((row) => row.key)
		);
	}

	async function returnSelection(keys: number[]) {
		const selected = reader;
		if (!manual || closed || finishing || active || !selected || keys.length === 0) return;
		await process(async () => {
			for (const key of keys) {
				if (closed) break;
				const row = rows.get(key);
				if (row?.lookup.mediaItem && readyToReturn(row))
					await submit(row, row.lookup.mediaItem, selected);
			}
		});
	}

	function addRow(tag: RFIDData, state: Pick<Row, 'autoReady' | 'presentation'>) {
		options.onDetection();
		const row: Row = {
			key: nextKey++,
			tag,
			context: options.getContext(),
			...state,
			lookup: { loading: true, mediaItem: null }
		};
		rows.set(row.key, row);
		void load(row);
	}

	async function load(row: Row) {
		row.lookup = { loading: true, mediaItem: row.lookup.mediaItem };
		publish();
		let lookup: Lookup;
		try {
			lookup = {
				loading: false,
				mediaItem: await options.lookup(checkoutIdentifier(row.tag), row.context)
			};
		} catch (error) {
			clientLogger.error({ err: error }, 'Failed to fetch media item for Return');
			lookup = { loading: false, mediaItem: null, error: m.unable_to_load_media_information() };
		}
		if (closed || rows.get(row.key) !== row) return;
		row.lookup = lookup;
		maybeAutoReturn(row);
		publish();
	}

	function reload(key: number) {
		const row = rows.get(key);
		if (row && !closed && !finishing && !row.lookup.loading) void load(row);
	}

	function maybeAutoReturn(row: Row) {
		if (
			manual ||
			finishing ||
			!reviewing(row) ||
			!row.autoReady ||
			row.lookup.loading ||
			!sameTerminal(row)
		)
			return;
		const warning = options.getWarning();
		if (warning) row.blocked = warning;
		else if (row.lookup.mediaItem && reader) {
			const selected = reader;
			const media = row.lookup.mediaItem;
			void process(() => submit(row, media, selected));
		} else
			record(row, {
				status: 'failed',
				mediaItem: null,
				directive: null,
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

	async function submit(row: Row, media: MediaItem, selected: ReturnReader) {
		const tag = row.tag;
		row.returning = true;
		if (manual) clearReviewRows(checkoutIdentifier(tag));
		publish();
		let result: LmsActionResult;
		try {
			result = await options.submit(checkoutIdentifier(tag), row.context);
		} catch (error) {
			clientLogger.error({ err: error }, 'Return item call failed');
			result = { ok: false, reasonKey: 'error_unexpected_return' };
		}
		if (!result.ok) {
			record(
				row,
				{
					status: 'failed',
					mediaItem: media,
					directive: media.returnDirective ?? null,
					message: localized(result.reasonKey) ?? result.reason ?? m.error_failed_to_return()
				},
				tag
			);
			return;
		}
		const current = manual ? presentations.readyTag(row.presentation) : row.tag;
		const rfidWarning =
			!closed && current
				? await secure(selected, current.id)
				: m.rfid_security_update_warning({ error: m.reader_error_tag_not_detected() });
		record(
			row,
			{
				status: 'success',
				mediaItem: result.item ?? media,
				directive: result.directive ?? media.returnDirective ?? null,
				message:
					localized(result.messageKey) ?? result.message ?? m.successfully_returned_message(),
				rfidWarning
			},
			tag
		);
		// The card refresh must not hold up the RFID operation or the recorded result.
		if (!closed && !finishing) void load(row);
	}

	async function secure(selected: ReturnReader, epc: string) {
		try {
			const result = await selected.secure(epc);
			if (result.success) return;
			throw new Error(result.message ?? m.unknown_error());
		} catch (error) {
			clientLogger.error({ err: error }, 'Failed to secure item after Return');
			return m.rfid_security_update_warning({
				error: formatReaderOperationError(classifyReaderOperationError('secure', error))
			});
		}
	}

	function record(row: Row, result: Omit<Outcome, 'rfidData' | 'timestamp'>, tag = row.tag) {
		row.returning = false;
		row.outcome = { ...result, rfidData: tag, timestamp: Date.now() };
		options.onOutcome(row.outcome);
		publish();
	}

	async function retrySecurity(key: number) {
		const row = rows.get(key);
		const outcome = row?.outcome;
		const selected = reader;
		if (
			closed ||
			finishing ||
			!selected ||
			!row ||
			outcome?.status !== 'success' ||
			!outcome.rfidWarning ||
			row.retrying ||
			(manual && active)
		)
			return;
		const tag = retryTag(row);
		if (!tag) return;
		await process(async () => {
			row.retrying = true;
			publish();
			const rfidWarning = await secure(selected, tag.id);
			row.retrying = false;
			record(row, { ...outcome, rfidWarning }, outcome.rfidData);
		});
	}

	function restore(items: SessionItem[]) {
		const seen = new Set<string>();
		const unique = items.filter(({ rfidData }) => {
			const identity = getItemIdentity(rfidData);
			if (seen.has(identity)) return false;
			seen.add(identity);
			return true;
		});
		for (const item of unique.reverse()) {
			const key = nextKey++;
			rows.set(key, {
				key,
				tag: item.rfidData,
				context: options.getContext(),
				lookup: { loading: false, mediaItem: item.mediaItem },
				outcome: { ...item, status: item.status === 'success' ? 'success' : 'failed' }
			});
		}
		publish();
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
		stop?.();
		stop = undefined;
		reader = undefined;
	}

	return { monitor, restore, remove, reload, returnOne, returnAll, retrySecurity, finish, dispose };
}
