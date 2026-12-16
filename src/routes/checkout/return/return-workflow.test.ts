import { describe, expect, it, vi } from 'vitest';
import { createIdleCountdown } from '#lib/client/idle-countdown.js';
import type { CheckoutContext, LmsActionResult, MediaItem } from '#lib/lms/lms.js';
import type { RFIDData, RFIDEventCallback, RFIDEventType } from '#lib/reader/interface.js';
import { m } from '#lib/paraglide/messages.js';
import { getItemIdentity, type SessionItem } from '#lib/stores/checkout-session.js';
import { createReturnWorkflow, type ReturnView } from './return-workflow.js';

const terminal = { checkoutProfileId: 'desk-west' };
const lookupCart = { binId: 'local', label: 'Local cart' };
const transitCart = { binId: 'transit', label: 'Transit cart', message: 'Use the blue cart' };
const media = (barcode: string): MediaItem => ({ barcode, returnDirective: lookupCart });

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => (resolve = done));
	return { promise, resolve };
}

function kiosk(autoReturn?: boolean) {
	let listener: RFIDEventCallback | undefined;
	let view: ReturnView;
	let context = terminal;
	let warning: string | null = null;
	const stop = vi.fn(() => (listener = undefined));
	const lookup = vi.fn<
		(barcode: string, context?: CheckoutContext, refresh?: boolean) => Promise<MediaItem | null>
	>(async (barcode) => media(barcode));
	const submit = vi.fn<(barcode: string, context?: CheckoutContext) => Promise<LmsActionResult>>(
		async () => ({ ok: true, directive: transitCart })
	);
	const secure = vi.fn<(epc: string) => Promise<{ success: boolean; message?: string }>>(
		async () => ({ success: true })
	);
	const outcomes = new Map<string, SessionItem>();
	const done = vi.fn();
	const workflow = createReturnWorkflow({
		autoReturn,
		getContext: () => context,
		getWarning: () => warning,
		lookup,
		submit,
		onChange: (next) => (view = next),
		onDetection: vi.fn(),
		onOutcome: (outcome) => outcomes.set(getItemIdentity(outcome.rfidData), outcome),
		onDone: done
	});
	workflow.monitor({
		secure,
		startMonitoring: (callback) => {
			listener = callback;
			return stop;
		}
	});
	return {
		workflow,
		lookup,
		submit,
		secure,
		outcomes,
		done,
		stop,
		get view() {
			return view;
		},
		setTerminal: (next: typeof terminal) => (context = next),
		setWarning: (next: string | null) => (warning = next),
		emitTag(type: RFIDEventType, item: RFIDData) {
			listener?.({ type, item });
		},
		emit(type: RFIDEventType, barcode = 'book', stable?: boolean, id = `tag-${barcode}`) {
			listener?.({ type, item: { id, mediaId: barcode, timestamp: new Date(), stable } });
		}
	};
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('automatic Return', () => {
	it('clears only the lifted book after a pre-submission warning and can return it on re-detection', async () => {
		const desk = kiosk();
		const warning = 'Checkout unavailable';
		desk.setWarning(warning);
		desk.emit('added');
		desk.emit('added', 'other');
		await settle();

		desk.emit('unstable');
		expect(desk.view.rows.find((row) => row.tag.mediaId === 'book')).toMatchObject({
			status: 'failed',
			message: warning
		});
		expect(desk.submit).not.toHaveBeenCalled();
		desk.emit('removed');
		expect(desk.view.rows.map((row) => row.tag.mediaId)).toEqual(['other']);

		desk.setWarning(null);
		desk.emit('added');
		await settle();
		expect(desk.submit.mock.calls).toEqual([['book', terminal]]);
		expect(desk.view.rows[0]).toMatchObject({ status: 'success', directive: transitCart });
	});

	it.each(['lookup-first', 'stable-first', 'legacy-added'])(
		'returns and secures once (%s)',
		async (ordering) => {
			const desk = kiosk();
			const lookup = deferred<MediaItem>();
			desk.lookup.mockReturnValueOnce(lookup.promise);
			desk.emit('added', 'book', ordering === 'legacy-added' ? undefined : false);
			if (ordering === 'stable-first') desk.emit('stable');
			lookup.resolve(media('book'));
			await settle();
			if (ordering === 'lookup-first') {
				expect(desk.submit).not.toHaveBeenCalled();
				expect(desk.view.rows[0].message).toContain('Please reposition the book');
				desk.emit('stable');
				await settle();
			}
			desk.emit('stable');
			expect(desk.lookup).toHaveBeenNthCalledWith(1, 'book', terminal, false);
			expect(desk.submit.mock.calls).toEqual([['book', terminal]]);
			expect(desk.secure.mock.calls).toEqual([['tag-book']]);
			expect(desk.outcomes.get('book')).toMatchObject({
				status: 'success',
				directive: transitCart
			});
		}
	);

	it.each(['not-on-loan', 'on-loan', 'unknown', undefined] as const)(
		'shows the informational outcome only with pre-scan not-on-loan evidence (%s)',
		async (loanEvidence) => {
			const desk = kiosk();
			desk.lookup.mockResolvedValue({ ...media('book'), loanEvidence });
			desk.submit.mockResolvedValue({
				ok: true,
				item: { ...media('book'), loanEvidence: 'not-on-loan' },
				directive: transitCart
			});
			desk.emit('added');
			await settle();

			expect(desk.submit).toHaveBeenCalledExactlyOnceWith('book', terminal);
			expect(desk.secure).toHaveBeenCalledExactlyOnceWith('tag-book');
			const outcome = desk.outcomes.get('book');
			expect(outcome).toMatchObject({
				status: 'success',
				directive: transitCart,
				message:
					loanEvidence === 'not-on-loan'
						? 'This item was not on loan. No new return was recorded.'
						: m.successfully_returned_message()
			});
			expect(Boolean(outcome?.returnWithoutLoan)).toBe(loanEvidence === 'not-on-loan');
		}
	);

	it('keeps a rejected scan-in failed even when the item was not on loan', async () => {
		const desk = kiosk();
		desk.lookup.mockResolvedValue({ ...media('book'), loanEvidence: 'not-on-loan' });
		desk.submit.mockResolvedValue({ ok: false, reason: 'Refused' });
		desk.emit('added');
		await settle();

		expect(desk.outcomes.get('book')).toMatchObject({ status: 'failed', message: 'Refused' });
		expect(desk.secure).not.toHaveBeenCalled();
	});

	it('leaves a successful item with an RFID warning if the presentation was replaced during Return', async () => {
		const desk = kiosk();
		const pending = deferred<LmsActionResult>();
		desk.submit.mockReturnValueOnce(pending.promise);
		desk.emit('added');
		await settle();
		const key = desk.view.rows[0].key;
		desk.emit('removed');
		expect(desk.view.rows[0]).toMatchObject({ key, status: 'returning' });
		desk.emit('added', 'book', true, 'replacement');
		pending.resolve({ ok: true, directive: transitCart });
		await settle();
		expect(desk.secure).not.toHaveBeenCalled();
		expect(desk.outcomes.get('book')).toMatchObject({
			rfidData: { id: 'tag-book' },
			status: 'success',
			directive: transitCart,
			rfidWarning: expect.any(String)
		});

		desk.emit('added', 'book', true); // The original EPC is preferred if it is ready again.
		await desk.workflow.retrySecurity(key);
		expect(desk.submit.mock.calls).toEqual([['book', terminal]]);
		expect(desk.secure.mock.calls).toEqual([['tag-book']]);
		expect(desk.outcomes.get('book')).toMatchObject({
			directive: transitCart,
			rfidWarning: undefined
		});
	});

	it('records a completed missing lookup without returning or securing', async () => {
		const desk = kiosk();
		desk.lookup.mockResolvedValue(null);
		desk.emit('added');
		await settle();
		expect(desk.submit).not.toHaveBeenCalled();
		expect(desk.secure).not.toHaveBeenCalled();
		expect(desk.outcomes.get('book')).toMatchObject({
			status: 'failed',
			message: m.item_not_found_in_lms_message()
		});
	});
});

describe('manual Return', () => {
	it('requires a completed lookup, live readiness and explicit confirmation', async () => {
		const desk = kiosk(false);
		const lookup = deferred<MediaItem>();
		desk.lookup.mockReturnValueOnce(lookup.promise);
		desk.emit('added', 'book', false);
		const key = desk.view.rows[0].key;
		await desk.workflow.returnOne(key);
		lookup.resolve(media('book'));
		await settle();
		await desk.workflow.returnAll();
		expect(desk.view.rows[0].canReturn).toBe(false);
		desk.emit('stable');
		expect(desk.view.rows[0].canReturn).toBe(true);
		desk.emit('updated', 'book', false);
		await desk.workflow.returnOne(key);
		expect(desk.submit).not.toHaveBeenCalled();
		desk.emit('updated', 'book', true);
		expect(desk.submit).not.toHaveBeenCalled();
		await Promise.all([
			desk.workflow.returnOne(key),
			desk.workflow.returnAll(),
			desk.workflow.returnOne(key)
		]);
		expect(desk.submit.mock.calls).toEqual([['book', terminal]]);
		expect(desk.secure.mock.calls).toEqual([['tag-book']]);
	});

	it('does not make a completed null lookup eligible or record an unconfirmed outcome', async () => {
		const desk = kiosk(false);
		desk.lookup.mockResolvedValue(null);
		desk.emit('added');
		await settle();
		expect(desk.view.rows[0].canReturn).toBe(false);
		await desk.workflow.returnAll();
		expect(desk.submit).not.toHaveBeenCalled();
		expect(desk.secure).not.toHaveBeenCalled();
		expect(desk.outcomes.size).toBe(0);
	});

	it('keeps a removed book excluded across duplicate tags and ignores stale lookups', async () => {
		const desk = kiosk(false);
		const stale = deferred<MediaItem>();
		desk.lookup.mockReturnValueOnce(stale.promise);
		desk.emit('added');
		desk.emit('added', 'book', true, 'second-tag');
		const removedKey = desk.view.rows[1].key;
		expect(desk.workflow.remove(removedKey)).toBe(true);
		desk.emit('stable');
		desk.emit('removed');
		desk.emit('added');
		stale.resolve({ barcode: 'book', title: 'stale result' });
		await settle();
		expect(desk.view.rows).toHaveLength(0);
		desk.emit('removed');
		desk.emit('removed', 'book', undefined, 'second-tag');
		desk.emit('added');
		await settle();
		expect(desk.view.rows[0]).toMatchObject({
			canReturn: true,
			lookup: { mediaItem: media('book') }
		});
		await desk.workflow.returnOne(removedKey);
		expect(desk.submit).not.toHaveBeenCalled();
		await desk.workflow.returnAll();
		expect(desk.submit.mock.calls).toEqual([['book', terminal]]);
	});

	it('keeps both Remove exclusions when a tag changes to an already excluded barcode', async () => {
		const desk = kiosk(false);
		desk.emit('added', 'first', true, 'first-epc');
		desk.emit('added', 'second', true, 'second-epc');
		for (const row of desk.view.rows) expect(desk.workflow.remove(row.key)).toBe(true);

		desk.emit('updated', 'second', true, 'first-epc');
		desk.emit('removed', 'second', undefined, 'second-epc');
		desk.emit('added', 'second', true, 'third-epc');
		await settle();
		await desk.workflow.returnAll();
		expect(desk.view.rows).toHaveLength(0);
		expect(desk.submit).not.toHaveBeenCalled();

		desk.emit('removed', 'second', undefined, 'first-epc');
		desk.emit('removed', 'second', undefined, 'third-epc');
		desk.emit('added', 'second', true, 'third-epc');
		await settle();
		await desk.workflow.returnAll();
		expect(desk.submit.mock.calls).toEqual([['second', terminal]]);
	});

	it('drops a lookup if its observation leaves and the same EPC is reused', async () => {
		const desk = kiosk(false);
		const stale = deferred<MediaItem>();
		const current = deferred<MediaItem>();
		desk.lookup.mockReturnValueOnce(stale.promise).mockReturnValueOnce(current.promise);
		desk.emit('added', 'book', true, 'epc');
		desk.emit('removed', 'book', undefined, 'epc');
		desk.emit('added', 'new-book', true, 'epc');
		stale.resolve(media('book'));
		await settle();
		await desk.workflow.returnAll();
		expect(desk.submit).not.toHaveBeenCalled();
		current.resolve(media('new-book'));
		await settle();
		await desk.workflow.returnAll();
		expect(desk.submit.mock.calls).toEqual([['new-book', terminal]]);
	});

	it('does not use a stale lookup when the reader mutates and reuses a tag object', async () => {
		const desk = kiosk(false);
		const stale = deferred<MediaItem>();
		const latest = deferred<MediaItem>();
		desk.lookup.mockReturnValueOnce(stale.promise).mockReturnValueOnce(latest.promise);
		const tag = { id: 'epc', mediaId: 'original', stable: true, timestamp: new Date() };
		desk.emitTag('added', tag);
		tag.mediaId = 'changed';
		desk.emitTag('updated', tag);
		stale.resolve(media('original'));
		await settle();
		await desk.workflow.returnAll();
		expect(desk.submit).not.toHaveBeenCalled();
		latest.resolve(media('changed'));
		await settle();
		await desk.workflow.returnAll();
		expect(desk.submit).not.toHaveBeenCalled();
		expect(desk.secure).not.toHaveBeenCalled();
		desk.emitTag('stable', tag);
		await desk.workflow.returnAll();
		expect(desk.submit.mock.calls).toEqual([['changed', terminal]]);
		expect(desk.secure.mock.calls).toEqual([['epc']]);
	});

	it.each([true, false])(
		'does not submit a lookup made at the previous terminal (auto=%s)',
		async (auto) => {
			const desk = kiosk(auto);
			const lookup = deferred<MediaItem>();
			const newTerminal = { checkoutProfileId: 'desk-east' };
			desk.lookup.mockReturnValueOnce(lookup.promise);
			desk.emit('added');
			const key = desk.view.rows[0].key;
			desk.setTerminal(newTerminal);
			lookup.resolve(media('book'));
			await settle();
			await desk.workflow.returnOne(key);
			expect(desk.submit).not.toHaveBeenCalled();
			desk.emit('removed');
			desk.emit('added');
			await settle();
			await desk.workflow.returnAll();
			expect(desk.lookup).toHaveBeenNthCalledWith(2, 'book', newTerminal, false);
			expect(desk.submit.mock.calls).toEqual([['book', newTerminal]]);
		}
	);

	it('preserves both recorded outcomes when an EPC is reused for a different book', async () => {
		const desk = kiosk(false);
		for (const barcode of ['first', 'second']) {
			desk.emit('added', barcode, true, 'epc');
			await settle();
			await desk.workflow.returnAll();
			desk.emit('removed', barcode, undefined, 'epc');
		}
		expect(desk.submit.mock.calls).toEqual([
			['first', terminal],
			['second', terminal]
		]);
		expect([...desk.outcomes.values()].map(({ rfidData }) => rfidData.mediaId)).toEqual([
			'first',
			'second'
		]);
	});

	it('requires its own readiness signal when an update changes the barcode on an EPC', async () => {
		const desk = kiosk(false);
		desk.emit('added', 'book', true, 'epc');
		await settle();
		desk.emit('updated', 'changed-book', undefined, 'epc');
		await settle();
		expect(desk.view.rows[0].canReturn).toBe(false);
		await desk.workflow.returnAll();
		expect(desk.submit).not.toHaveBeenCalled();
		desk.emit('stable', 'changed-book', true, 'epc');
		await desk.workflow.returnAll();
		expect(desk.submit.mock.calls).toEqual([['changed-book', terminal]]);
	});

	it('rechecks the batch snapshot, continues after refusals and waits for Done', async () => {
		const desk = kiosk(false);
		const first = deferred<LmsActionResult>();
		desk.submit.mockReturnValueOnce(first.promise);
		for (const barcode of ['last', 'unsteady', 'lifted', 'refused']) desk.emit('added', barcode);
		await settle();
		const batch = desk.workflow.returnAll();
		expect(desk.submit.mock.calls).toEqual([['refused', terminal]]);
		desk.emit('removed', 'lifted');
		desk.emit('added', 'lifted');
		desk.emit('unstable', 'unsteady');
		desk.emit('added', 'later');
		desk.workflow.finish();
		await desk.workflow.returnAll();
		expect(desk.done).not.toHaveBeenCalled();
		first.resolve({ ok: false, reason: 'Refused' });
		await batch;
		expect(desk.submit.mock.calls).toEqual([
			['refused', terminal],
			['last', terminal]
		]);
		expect(desk.secure.mock.calls).toEqual([['tag-last']]);
		expect([...desk.outcomes.values()]).toMatchObject([
			{ status: 'failed' },
			{ status: 'success', directive: transitCart }
		]);
		expect(desk.done).toHaveBeenCalledOnce();
		expect(desk.stop).toHaveBeenCalledOnce();
	});

	it('keeps the LMS return directive after a tag changes identity and only retries security after re-presentation', async () => {
		const desk = kiosk(false);
		const returned = deferred<LmsActionResult>();
		desk.submit.mockReturnValueOnce(returned.promise);
		desk.emit('added');
		await settle();
		const key = desk.view.rows[0].key;
		const action = desk.workflow.returnOne(key);
		desk.emit('updated', 'other', true, 'tag-book');
		returned.resolve({ ok: true, directive: transitCart });
		await action;
		expect(desk.secure).not.toHaveBeenCalled();
		await desk.workflow.retrySecurity(key);
		expect(desk.secure).not.toHaveBeenCalled();
		const warningOutcome = desk.outcomes.get('book');
		expect(warningOutcome).toMatchObject({
			status: 'success',
			directive: transitCart,
			rfidWarning: expect.any(String)
		});
		const restored = kiosk(false);
		restored.workflow.restore([...desk.outcomes.values()]);
		expect(restored.view.rows).toHaveLength(1);
		const restoredKey = restored.view.rows[0].key;
		restored.emit('added', 'book', true, 'changed-epc');
		restored.secure.mockResolvedValueOnce({ success: false, message: 'RFID write refused' });
		await restored.workflow.retrySecurity(restoredKey);
		expect(restored.outcomes.get('book')).toMatchObject({
			directive: transitCart,
			rfidWarning: expect.any(String)
		});
		await restored.workflow.retrySecurity(restoredKey);
		expect(restored.submit).not.toHaveBeenCalled();
		expect(restored.secure.mock.calls).toEqual([['changed-epc'], ['changed-epc']]);
		expect(restored.outcomes.get('book')).toMatchObject({
			status: 'success',
			directive: transitCart,
			rfidWarning: undefined
		});
	});

	it.each([true, false])(
		'keeps the item metadata visible after a bare successful Return without another lookup (auto=%s)',
		async (auto) => {
			const desk = kiosk(auto);
			desk.submit.mockResolvedValueOnce({ ok: true });
			desk.emit('added');
			await settle();
			if (!auto) await desk.workflow.returnAll();
			expect(desk.view.rows[0]).toMatchObject({
				status: 'success',
				directive: null,
				lookup: { loading: false, mediaItem: media('book') }
			});
			desk.workflow.finish();
			expect(desk.lookup.mock.calls).toEqual([['book', terminal, false]]);
			expect(desk.submit.mock.calls).toEqual([['book', terminal]]);
			expect(desk.secure.mock.calls).toEqual([['tag-book']]);
			expect(desk.done).toHaveBeenCalledOnce();
			expect(desk.outcomes.get('book')).toMatchObject({ status: 'success', directive: null });
		}
	);

	it.each([true, false])(
		'does not show the lookup cart if scan-in found no directive (auto=%s)',
		async (auto) => {
			const desk = kiosk(auto);
			desk.submit.mockResolvedValueOnce({
				ok: true,
				item: { barcode: 'book', title: 'After scan-in' }
			});
			desk.emit('added');
			await settle();
			if (!auto) await desk.workflow.returnAll();
			expect(desk.submit.mock.calls).toEqual([['book', terminal]]);
			expect(desk.secure.mock.calls).toEqual([['tag-book']]);
			expect(desk.view.rows[0]).toMatchObject({ status: 'success', directive: null });
			expect(desk.outcomes.get('book')).toMatchObject({
				status: 'success',
				mediaItem: { title: 'After scan-in' },
				directive: null
			});
		}
	);

	it('waits for the RFID security update after inactivity', async () => {
		const desk = kiosk(false);
		desk.emit('added');
		await settle();
		vi.useFakeTimers();
		const write = deferred<{ success: boolean }>();
		desk.secure.mockReturnValueOnce(write.promise);
		const timer = createIdleCountdown({
			seconds: 1,
			onTick: () => {},
			onExpired: desk.workflow.finish
		});
		try {
			timer.start();
			const action = desk.workflow.returnAll();
			await vi.advanceTimersByTimeAsync(1000);
			expect(desk.secure).toHaveBeenCalledOnce();
			expect(desk.done).not.toHaveBeenCalled();
			write.resolve({ success: true });
			await action;
			expect(desk.done).toHaveBeenCalledOnce();
			expect(desk.lookup).toHaveBeenCalledOnce();
		} finally {
			timer.stop();
			vi.useRealTimers();
		}
	});
});
