import { afterEach, describe, expect, it, vi } from 'vitest';
import { createIdleCountdown } from '#lib/client/idle-countdown.js';
import type { LmsActionResult, MediaItem } from '#lib/lms/lms.js';
import type { RFIDData, RFIDEventCallback, RFIDEventType } from '#lib/reader/interface.js';
import { getItemIdentity, type SessionItem } from '#lib/stores/checkout-session.js';
import { createBorrowWorkflow, type BorrowView } from './borrow-workflow.js';

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((settle) => {
		resolve = settle;
	});
	return { promise, resolve };
}

const book = (barcode: string): MediaItem => ({ barcode, title: `Book ${barcode}` });

function kiosk(autoBorrow?: boolean, restored: SessionItem[] = []) {
	let listener: RFIDEventCallback | undefined;
	let view!: BorrowView;
	let warning: string | null = null;
	const outcomes = [...restored];
	const lookup = vi.fn<(barcode: string, refresh?: boolean) => Promise<MediaItem | null>>(
		async (barcode) => book(barcode)
	);
	const borrow = vi.fn<(barcode: string) => Promise<LmsActionResult>>(async () => ({ ok: true }));
	const unsecure = vi.fn<(epc: string) => Promise<{ success: boolean; message?: string }>>(
		async () => ({ success: true })
	);
	const stop = vi.fn();
	const showSummary = vi.fn(() => outcomes.slice());
	const workflow = createBorrowWorkflow({
		autoBorrow,
		lookup,
		borrow,
		getWarning: () => warning,
		onChange: (next) => (view = next),
		onDetection: () => {},
		onOutcome: (outcome) => {
			const index = outcomes.findIndex(
				(previous) => getItemIdentity(previous.rfidData) === getItemIdentity(outcome.rfidData)
			);
			if (index === -1) outcomes.push(outcome);
			else outcomes[index] = outcome;
		},
		onDone: showSummary
	});
	workflow.restore(restored);
	workflow.monitor({
		startMonitoring(callback) {
			listener = callback;
			return stop;
		},
		unsecure
	});
	return {
		workflow,
		lookup,
		borrow,
		unsecure,
		outcomes,
		showSummary,
		stop,
		setWarning: (next: string | null) => (warning = next),
		get view() {
			return view;
		},
		emitTag(type: RFIDEventType, item: RFIDData) {
			listener?.({ type, item });
		},
		emit(type: RFIDEventType, barcode: string, stable?: boolean, epc = `epc-${barcode}`) {
			listener?.({ type, item: { id: epc, mediaId: barcode, stable, timestamp: new Date(0) } });
		},
		row(barcode: string) {
			const row = view.rows.find((row) => row.rfidData.mediaId === barcode);
			if (!row) throw new Error(`No row for ${barcode}`);
			return row;
		}
	};
}

// Yield to the same async lookup/loan/security continuations that the UI waits on.
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

afterEach(() => vi.useRealTimers());

it('reviews manual items and submits once only after the current observation is ready', async () => {
	const terminal = kiosk(false);
	const lookup = deferred<MediaItem>();
	terminal.lookup.mockReturnValueOnce(lookup.promise);
	terminal.emit('added', '101', false);
	const key = terminal.row('101').key;
	terminal.emit('stable', '101');
	await terminal.workflow.borrowOne(key);
	expect(terminal.row('101')).toMatchObject({ canBorrow: false, lookup: { loading: true } });
	expect(terminal.outcomes).toEqual([]);

	lookup.resolve(book('101'));
	await settle();
	expect(terminal.row('101').canBorrow).toBe(true);
	expect(terminal.borrow).not.toHaveBeenCalled();
	await Promise.all([terminal.workflow.borrowOne(key), terminal.workflow.borrowOne(key)]);
	terminal.emit('added', '101');

	expect(terminal.borrow.mock.calls).toEqual([['101']]);
	expect(terminal.unsecure.mock.calls).toEqual([['epc-101']]);
	expect(terminal.outcomes.map((item) => item.status)).toEqual(['success']);
});

describe('manual Borrow', () => {
	it('waits for readiness after lookup and disables a row when readiness is lost', async () => {
		const terminal = kiosk(false);
		terminal.emit('added', '101', false);
		await settle();
		const key = terminal.row('101').key;
		expect(terminal.row('101')).toMatchObject({ canBorrow: false, lookup: { loading: false } });
		terminal.emit('stable', '101');
		expect(terminal.row('101').canBorrow).toBe(true);
		terminal.emit('unstable', '101');
		terminal.emit('updated', '101'); // An update without readiness must not undo the unstable event.
		await terminal.workflow.borrowOne(key);
		expect(terminal.borrow).not.toHaveBeenCalled();
		terminal.emit('stable', '101');
		await terminal.workflow.borrowOne(key);
		expect(terminal.borrow.mock.calls).toEqual([['101']]);
	});

	it('distinguishes a missing lookup from a pending one and records neither as an attempt', async () => {
		const terminal = kiosk(false);
		const pending = deferred<null>();
		terminal.lookup.mockReturnValueOnce(pending.promise);
		terminal.emit('added', '404');
		const key = terminal.row('404').key;
		expect(terminal.row('404')).toMatchObject({ lookup: { loading: true }, canBorrow: false });
		pending.resolve(null);
		await settle();
		expect(terminal.row('404')).toMatchObject({
			lookup: { loading: false, mediaItem: null },
			canBorrow: false
		});
		await terminal.workflow.borrowOne(key);
		await terminal.workflow.borrowAll();
		terminal.workflow.finish();
		expect(terminal.borrow).not.toHaveBeenCalled();
		expect(terminal.unsecure).not.toHaveBeenCalled();
		expect(terminal.showSummary.mock.results[0].value).toEqual([]);
	});

	it('excludes Remove for the whole presence and ignores late lookup results after lifting', async () => {
		const terminal = kiosk(false);
		const stale = deferred<MediaItem>();
		const fresh = deferred<MediaItem>();
		terminal.lookup.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise);
		terminal.emit('added', '101');
		const removedKey = terminal.row('101').key;
		terminal.workflow.remove(removedKey);
		terminal.emit('added', '101');
		terminal.emit('unstable', '101');
		terminal.emit('stable', '101');
		expect(terminal.view.rows).toEqual([]);
		expect(terminal.lookup).toHaveBeenCalledTimes(1);

		terminal.emit('removed', '101');
		terminal.emit('added', '101');
		stale.resolve({ ...book('101'), title: 'stale title' });
		await settle();
		await terminal.workflow.borrowOne(removedKey);
		expect(terminal.row('101')).toMatchObject({
			lookup: { mediaItem: null, loading: true },
			canBorrow: false
		});
		expect(terminal.borrow).not.toHaveBeenCalled();
		fresh.resolve(book('101'));
		await settle();
		await terminal.workflow.borrowOne(terminal.row('101').key);
		expect(terminal.borrow.mock.calls).toEqual([['101']]);
	});

	it('waits for the new lookup when the reader mutates and reuses a tag object', async () => {
		const terminal = kiosk(false);
		const original = deferred<MediaItem>();
		const updated = deferred<MediaItem>();
		terminal.lookup.mockReturnValueOnce(original.promise).mockReturnValueOnce(updated.promise);
		const tag = { id: 'epc', mediaId: '101', stable: true, timestamp: new Date(0) };
		terminal.emitTag('added', tag);
		tag.mediaId = '202';
		terminal.emitTag('updated', tag);
		original.resolve(book('101'));
		await settle();
		await terminal.workflow.borrowAll();
		expect(terminal.borrow).not.toHaveBeenCalled();
		expect(terminal.unsecure).not.toHaveBeenCalled();
		updated.resolve(book('202'));
		await settle();
		terminal.emitTag('updated', tag); // Another unchanged `stable: true` is not fresh evidence.
		await terminal.workflow.borrowAll();
		expect(terminal.borrow).not.toHaveBeenCalled();
		expect(terminal.unsecure).not.toHaveBeenCalled();
		terminal.emitTag('stable', tag);
		await terminal.workflow.borrowAll();
		expect(terminal.borrow.mock.calls).toEqual([['202']]);
		expect(terminal.unsecure.mock.calls).toEqual([['epc']]);
	});

	it('requires its own lookup and readiness when the barcode on an EPC changes', async () => {
		const terminal = kiosk(false);
		const previous = deferred<MediaItem>();
		const current = deferred<MediaItem>();
		terminal.lookup.mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise);
		terminal.emit('added', '101', undefined, 'epc');
		const previousKey = terminal.row('101').key;
		terminal.emit('updated', '202', undefined, 'epc');
		previous.resolve(book('101'));
		await settle();
		await terminal.workflow.borrowOne(previousKey);
		await terminal.workflow.borrowAll();
		expect(terminal.borrow).not.toHaveBeenCalled();
		current.resolve(book('202'));
		await settle();
		await terminal.workflow.borrowAll();
		expect(terminal.borrow).not.toHaveBeenCalled();
		terminal.emit('stable', '202', true, 'epc');
		await terminal.workflow.borrowAll();
		expect(terminal.borrow.mock.calls).toEqual([['202']]);
	});

	it('does not inherit legacy readiness when the decoded barcode happens to equal the EPC', async () => {
		const terminal = kiosk(false);
		terminal.emit('added', '', true, 'legacy');
		await settle();
		terminal.emit('updated', 'legacy', true, 'legacy');
		await settle();
		await terminal.workflow.borrowAll();
		expect(terminal.borrow).not.toHaveBeenCalled();
		expect(terminal.unsecure).not.toHaveBeenCalled();
		terminal.emit('stable', 'legacy', true, 'legacy');
		await terminal.workflow.borrowAll();
		expect(terminal.borrow.mock.calls).toEqual([['legacy']]);
		expect(terminal.unsecure.mock.calls).toEqual([['legacy']]);
	});

	it('snapshots ready rows, rechecks presence and readiness, and continues after failure', async () => {
		const terminal = kiosk(false);
		const first = deferred<LmsActionResult>();
		terminal.borrow.mockReturnValueOnce(first.promise);
		for (const barcode of ['last', 'removed', 'unstable', 'hidden', 'first']) {
			terminal.emit('added', barcode);
		}
		terminal.emit('added', 'not-ready', false);
		await settle();

		const batch = terminal.workflow.borrowAll();
		expect(terminal.borrow.mock.calls).toEqual([['first']]);
		terminal.emit('removed', 'removed');
		terminal.emit('added', 'removed'); // A new presentation is not part of this snapshot.
		terminal.emit('unstable', 'unstable');
		terminal.workflow.remove(terminal.row('hidden').key);
		terminal.emit('added', 'late');
		terminal.emit('stable', 'not-ready');
		await terminal.workflow.borrowAll();
		await terminal.workflow.borrowOne(terminal.row('last').key);
		terminal.workflow.finish();
		expect(terminal.showSummary).not.toHaveBeenCalled();
		first.resolve({ ok: false, reason: 'Item cannot be loaned' });
		await batch;

		expect(terminal.showSummary).toHaveBeenCalledTimes(1);
		expect(terminal.borrow.mock.calls).toEqual([['first'], ['last']]);
		expect(terminal.unsecure.mock.calls).toEqual([['epc-last']]);
		expect(terminal.outcomes.map((item) => [item.rfidData.mediaId, item.status])).toEqual([
			['first', 'failed'],
			['last', 'success']
		]);
	});

	it('Remove excludes the selected barcode while any of its presentations remain', async () => {
		const terminal = kiosk(false);
		terminal.emit('added', '101', true, 'epc-a');
		terminal.emit('added', '101', true, 'epc-b');
		await settle();
		terminal.workflow.remove(terminal.row('101').key);
		terminal.emit('removed', '101', true, 'epc-b');
		await terminal.workflow.borrowAll();

		expect(terminal.view.rows).toEqual([]);
		expect(terminal.borrow).not.toHaveBeenCalled();
		terminal.emit('removed', '101', true, 'epc-a');
		terminal.emit('added', '101', true, 'epc-b');
		await settle();
		await terminal.workflow.borrowAll();
		expect(terminal.borrow.mock.calls).toEqual([['101']]);
	});

	it('does not submit the same barcode for two tags', async () => {
		const terminal = kiosk(false);
		terminal.emit('added', '101', true, 'epc-a');
		terminal.emit('added', '101', true, 'epc-b');
		await settle();
		await terminal.workflow.borrowAll();
		await terminal.workflow.borrowAll();
		expect(terminal.borrow.mock.calls).toEqual([['101']]);
		expect(terminal.unsecure.mock.calls).toEqual([['epc-b']]);
		expect(terminal.view.rows.map((row) => row.status)).toEqual(['success']);
	});

	it('borrows and restores two legacy items with empty barcodes as distinct outcomes', async () => {
		const terminal = kiosk(false);
		terminal.emit('added', '', true, 'first-epc');
		terminal.emit('added', '', true, 'second-epc');
		await settle();
		await terminal.workflow.borrowAll();
		terminal.workflow.finish();
		expect(terminal.borrow.mock.calls).toEqual([['second-epc'], ['first-epc']]);
		expect(terminal.unsecure.mock.calls).toEqual([['second-epc'], ['first-epc']]);
		const summary = terminal.showSummary.mock.results[0].value;
		const restored = kiosk(false, summary);
		expect(restored.view.rows.map((row) => row.rfidData.id)).toEqual(['second-epc', 'first-epc']);
	});

	it.each(['Done', 'inactivity'])(
		'%s waits for the loan and RFID write, then summarizes only attempts',
		async (trigger) => {
			vi.useFakeTimers();
			const terminal = kiosk(false);
			const loan = deferred<LmsActionResult>();
			const security = deferred<{ success: boolean }>();
			terminal.borrow.mockReturnValueOnce(loan.promise);
			terminal.unsecure.mockReturnValueOnce(security.promise);
			terminal.emit('added', 'unconfirmed');
			terminal.emit('added', 'confirmed');
			await vi.advanceTimersByTimeAsync(0);
			const work = terminal.workflow.borrowOne(terminal.row('confirmed').key);

			if (trigger === 'Done') terminal.workflow.finish();
			else {
				const idle = createIdleCountdown({
					seconds: 1,
					onTick: () => {},
					onExpired: terminal.workflow.finish
				});
				idle.start();
				await vi.advanceTimersByTimeAsync(1000);
			}
			expect(terminal.view.finishing).toBe(true);
			expect(terminal.showSummary).not.toHaveBeenCalled();
			expect(terminal.stop).not.toHaveBeenCalled();
			await terminal.workflow.borrowAll();
			loan.resolve({ ok: true });
			await vi.advanceTimersByTimeAsync(0);
			expect(terminal.unsecure.mock.calls).toEqual([['epc-confirmed']]);
			expect(terminal.showSummary).not.toHaveBeenCalled();
			security.resolve({ success: true });
			await work;

			terminal.emit('added', 'late'); // Even a callback delivered after unsubscribe must be ignored.
			terminal.workflow.finish();
			expect(terminal.borrow.mock.calls).toEqual([['confirmed']]);
			expect(terminal.stop).toHaveBeenCalledTimes(1);
			expect(terminal.showSummary).toHaveBeenCalledTimes(1);
			const summary = terminal.showSummary.mock.results[0].value;
			expect(summary.map((item: SessionItem) => item.rfidData.mediaId)).toEqual(['confirmed']);
			const reloaded = kiosk(false, summary);
			expect(reloaded.view.rows.map((row) => row.rfidData.mediaId)).toEqual(['confirmed']);
			reloaded.emit('added', 'confirmed');
			await reloaded.workflow.borrowAll();
			expect(reloaded.borrow).not.toHaveBeenCalled();
			expect(reloaded.unsecure).not.toHaveBeenCalled();
		}
	);

	it('records a successful loan without writing to a different tag identity after submission', async () => {
		const terminal = kiosk(false);
		const loan = deferred<LmsActionResult>();
		terminal.borrow.mockReturnValueOnce(loan.promise);
		terminal.emit('added', '101', true, 'epc');
		await settle();
		const work = terminal.workflow.borrowOne(terminal.row('101').key);
		terminal.emit('updated', '202', true, 'epc');
		loan.resolve({ ok: true });
		await work;

		expect(terminal.borrow.mock.calls).toEqual([['101']]);
		expect(terminal.unsecure).not.toHaveBeenCalled();
		expect(terminal.outcomes).toMatchObject([
			{ status: 'success', rfidWarning: expect.any(String) }
		]);
	});

	it('retries a legacy outcome once its recorded EPC reports the matching barcode and is ready', async () => {
		const terminal = kiosk(false);
		terminal.unsecure.mockResolvedValueOnce({ success: false, message: 'Not detected' });
		terminal.emit('added', '', true, 'legacy');
		await settle();
		const key = terminal.row('').key;
		await terminal.workflow.borrowOne(key);
		terminal.emit('updated', 'legacy', true, 'legacy');
		await terminal.workflow.retrySecurity(key);
		expect(terminal.unsecure.mock.calls).toEqual([['legacy']]);
		terminal.emit('stable', 'legacy', true, 'legacy');
		await terminal.workflow.retrySecurity(key);
		expect(terminal.borrow.mock.calls).toEqual([['legacy']]);
		expect(terminal.unsecure.mock.calls).toEqual([['legacy'], ['legacy']]);
		expect(terminal.outcomes[0]).toMatchObject({ status: 'success', rfidWarning: undefined });
	});

	it('keeps a successful item with an RFID warning and retries only the RFID security update', async () => {
		const terminal = kiosk(false);
		terminal.unsecure.mockResolvedValueOnce({ success: false, message: 'Not detected' });
		terminal.emit('added', '101');
		await settle();
		const key = terminal.row('101').key;
		await terminal.workflow.borrowOne(key);
		expect(terminal.outcomes).toMatchObject([
			{ status: 'success', rfidWarning: expect.any(String) }
		]);
		terminal.emit('removed', '101');
		await terminal.workflow.retrySecurity(key);
		expect(terminal.unsecure).toHaveBeenCalledTimes(1);
		terminal.emit('added', '101', true, 'ambiguous-epc');
		terminal.emit('added', '101', true, 'replacement-epc');
		await terminal.workflow.retrySecurity(key);
		expect(terminal.unsecure).toHaveBeenCalledTimes(1);
		terminal.emit('removed', '101', true, 'ambiguous-epc');
		terminal.emit('unstable', '202', false, 'epc-101');
		await terminal.workflow.retrySecurity(key);
		expect(terminal.unsecure).toHaveBeenCalledTimes(1); // The original EPC now identifies another item.
		terminal.emit('removed', '202', undefined, 'epc-101');
		await Promise.all([terminal.workflow.retrySecurity(key), terminal.workflow.retrySecurity(key)]);
		expect(terminal.borrow.mock.calls).toEqual([['101']]);
		expect(terminal.unsecure.mock.calls).toEqual([['epc-101'], ['replacement-epc']]);
		expect(terminal.outcomes[0]).toMatchObject({ status: 'success', rfidWarning: undefined });
	});
});

it.each([true, false])(
	'keeps the item metadata visible after a successful Borrow without another lookup (auto=%s)',
	async (auto) => {
		const terminal = kiosk(auto);
		terminal.emit('added', '101');
		await settle();
		if (!auto) await terminal.workflow.borrowOne(terminal.row('101').key);
		expect(terminal.row('101')).toMatchObject({
			status: 'success',
			lookup: { loading: false, mediaItem: book('101') }
		});
		terminal.workflow.finish();
		expect(terminal.lookup.mock.calls).toEqual([['101', false]]);
		expect(terminal.borrow.mock.calls).toEqual([['101']]);
		expect(terminal.unsecure.mock.calls).toEqual([['epc-101']]);
		expect(terminal.showSummary.mock.results[0].value).toMatchObject([{ status: 'success' }]);
	}
);

it.each([true, false])(
	'leaves a successful item with an RFID warning if the presentation was replaced during Borrow (auto=%s)',
	async (auto) => {
		const terminal = kiosk(auto);
		const loan = deferred<LmsActionResult>();
		terminal.borrow.mockReturnValueOnce(loan.promise);
		terminal.emit('added', '101');
		await settle();
		const key = terminal.row('101').key;
		if (!auto) void terminal.workflow.borrowOne(key);
		terminal.emit('removed', '101');
		expect(terminal.row('101')).toMatchObject({ key, status: 'lending' });
		terminal.emit('added', '101', true, 'replacement');
		terminal.emit('unstable', '101', false, 'ambiguous');
		loan.resolve({ ok: true });
		await settle();
		expect(terminal.unsecure).not.toHaveBeenCalled();
		expect(terminal.outcomes[0]).toMatchObject({
			rfidData: { id: 'epc-101' },
			status: 'success',
			rfidWarning: expect.any(String)
		});

		await terminal.workflow.retrySecurity(key);
		expect(terminal.unsecure).not.toHaveBeenCalled();
		terminal.emit('removed', '101', undefined, 'ambiguous');
		await terminal.workflow.retrySecurity(key);
		expect(terminal.borrow.mock.calls).toEqual([['101']]);
		expect(terminal.unsecure.mock.calls).toEqual([['replacement']]);
		expect(terminal.outcomes[0]).toMatchObject({
			rfidData: { id: 'epc-101' },
			status: 'success',
			rfidWarning: undefined
		});
	}
);

describe('automatic Borrow', () => {
	it('clears only the lifted book after a pre-submission warning and can borrow it on re-detection', async () => {
		const terminal = kiosk();
		const warning = 'Checkout unavailable';
		terminal.setWarning(warning);
		terminal.emit('added', '101');
		terminal.emit('added', '202');
		await settle();

		terminal.emit('unstable', '101');
		expect(terminal.row('101')).toMatchObject({ status: 'failed', message: warning });
		expect(terminal.borrow).not.toHaveBeenCalled();
		terminal.emit('removed', '101');
		expect(terminal.view.rows.map((row) => row.rfidData.mediaId)).toEqual(['202']);

		terminal.setWarning(null);
		terminal.emit('added', '101');
		await settle();
		expect(terminal.borrow.mock.calls).toEqual([['101']]);
		expect(terminal.row('101').status).toBe('success');
	});

	it.each(['added', 'stable'] as const)(
		'discards the old barcode lookup and waits for %s',
		async (trigger) => {
			const terminal = kiosk();
			const original = deferred<MediaItem>();
			const updated = deferred<MediaItem>();
			terminal.lookup.mockReturnValueOnce(original.promise).mockReturnValueOnce(updated.promise);
			const tag = { id: 'epc', mediaId: '101', stable: true, timestamp: new Date(0) };
			terminal.emitTag('added', tag);
			tag.mediaId = '202';
			terminal.emitTag('updated', tag);
			original.resolve(book('101'));
			await settle();
			expect(terminal.lookup.mock.calls).toEqual([['101', false]]);
			expect(terminal.borrow).not.toHaveBeenCalled();
			expect(terminal.unsecure).not.toHaveBeenCalled();

			terminal.emitTag(trigger, tag);
			await settle();
			expect(terminal.borrow).not.toHaveBeenCalled();
			updated.resolve(book('202'));
			await settle();
			expect(terminal.borrow.mock.calls).toEqual([['202']]);
			expect(terminal.unsecure.mock.calls).toEqual([['epc']]);
			expect(terminal.outcomes).toMatchObject([
				{ rfidData: { mediaId: '202' }, status: 'success' }
			]);
		}
	);

	it.each(['lookup first', 'stable first', 'legacy added'])(
		'borrows once with %s',
		async (order) => {
			const terminal = kiosk();
			const lookup = deferred<MediaItem>();
			terminal.lookup.mockReturnValueOnce(lookup.promise);
			terminal.emit('added', '101', order === 'legacy added' ? undefined : false);
			if (order === 'stable first') terminal.emit('stable', '101');
			else if (order === 'lookup first') {
				lookup.resolve(book('101'));
				await settle();
			}
			expect(terminal.borrow).not.toHaveBeenCalled();
			if (order !== 'legacy added') terminal.emit('stable', '101');
			lookup.resolve(book('101'));
			await settle();
			terminal.emit('stable', '101');
			terminal.emit('added', '101');

			expect(terminal.borrow.mock.calls).toEqual([['101']]);
			expect(terminal.unsecure.mock.calls).toEqual([['epc-101']]);
			expect(terminal.borrow.mock.invocationCallOrder[0]).toBeLessThan(
				terminal.unsecure.mock.invocationCallOrder[0]
			);
			expect(terminal.outcomes.map((item) => item.status)).toEqual(['success']);
		}
	);

	it('does not auto-Borrow from an ordinary readiness update', async () => {
		const terminal = kiosk();
		const lookup = deferred<MediaItem>();
		terminal.lookup.mockReturnValueOnce(lookup.promise);
		terminal.emit('added', '101', false);
		terminal.emit('updated', '101', true);
		lookup.resolve(book('101'));
		await settle();
		expect(terminal.borrow).not.toHaveBeenCalled();
		expect(terminal.unsecure).not.toHaveBeenCalled();
		terminal.emit('stable', '101');
		await settle();
		expect(terminal.borrow.mock.calls).toEqual([['101']]);
		expect(terminal.unsecure.mock.calls).toEqual([['epc-101']]);
	});

	it('records a completed missing lookup without lending or unsecuring', async () => {
		const terminal = kiosk();
		terminal.lookup.mockResolvedValueOnce(null);
		terminal.emit('added', '404');
		await settle();

		expect(terminal.borrow).not.toHaveBeenCalled();
		expect(terminal.unsecure).not.toHaveBeenCalled();
		expect(terminal.outcomes).toMatchObject([{ status: 'failed', mediaItem: null }]);
	});
});
