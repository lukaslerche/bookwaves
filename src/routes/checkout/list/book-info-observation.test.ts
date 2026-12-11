import { afterEach, expect, it, vi } from 'vitest';
import type { MediaItem } from '#lib/lms/lms.js';
import type {
	RFIDData,
	RFIDEventCallback,
	RFIDEventType,
	RFIDReader
} from '#lib/reader/interface.js';
import { monitorBookInfo, type BookInfoRow } from './book-info-observation.js';

const origin = { middlewareId: 'desk', readerId: 'pad', middlewareType: 'feig' };
const tag: RFIDData = {
	id: 'epc',
	mediaId: '000042',
	tagType: 'DE290',
	timestamp: new Date(),
	rawSecured: true
};

function setup({
	readerOrigin = origin,
	alma = true,
	mode = 'observe',
	isCurrent
}: {
	readerOrigin?: Parameters<typeof monitorBookInfo>[0]['origin'];
	alma?: boolean;
	mode?: 'off' | 'observe' | 'sync';
	isCurrent?: () => boolean;
} = {}) {
	let rows: BookInfoRow[] = [];
	let send!: RFIDEventCallback;
	let unavailable!: () => void;
	const unsubscribe = vi.fn();
	const reader = {
		startMonitoring(callback: RFIDEventCallback, onUnavailable: () => void) {
			send = callback;
			unavailable = onUnavailable;
			return unsubscribe;
		},
		secure: vi.fn(),
		unsecure: vi.fn(),
		isNotificationReady: vi.fn().mockResolvedValue(true),
		writeNotificationSecurity: vi.fn().mockResolvedValue({
			success: true,
			epc: tag.id,
			tagType: tag.tagType,
			secured: false
		})
	};
	const lms = {
		getItem: vi.fn<(barcode: string, includeLoanEvidence: boolean) => Promise<MediaItem | null>>(),
		borrowItem: vi.fn(),
		returnItem: vi.fn()
	};
	const log = vi.fn();
	const onChange = vi.fn((value: BookInfoRow[]) => (rows = value));
	const { stop: dispose, refresh } = monitorBookInfo({
		reader,
		mode,
		isCurrent,
		origin: readerOrigin,
		alma,
		lookup: lms.getItem,
		onChange,
		onDiscrepancy: log
	});
	return {
		get rows() {
			return rows;
		},
		emit: (type: RFIDEventType, item = tag) => send({ type, item }),
		unavailable: () => unavailable(),
		unsubscribe,
		dispose,
		refresh,
		onChange,
		log,
		reader,
		lms
	};
}

afterEach(() => vi.useRealTimers());

it('syncs a ready mismatch on its reader once and only reports Synced after confirmation', async () => {
	vi.useFakeTimers();
	const bookInfo = setup({ mode: 'sync' });
	bookInfo.lms.getItem.mockResolvedValue({ barcode: '000042', loanEvidence: 'on-loan' });
	const finish = Promise.withResolvers<Awaited<ReturnType<RFIDReader['secure']>>>();
	bookInfo.reader.writeNotificationSecurity.mockReturnValue(finish.promise);
	bookInfo.emit('added');
	await vi.advanceTimersByTimeAsync(0);
	expect(bookInfo.reader.writeNotificationSecurity).not.toHaveBeenCalled();

	bookInfo.emit('stable');
	await vi.advanceTimersByTimeAsync(0);
	expect(bookInfo.rows[0].securityStatus).toBe('syncing');
	expect(bookInfo.reader.writeNotificationSecurity.mock.calls).toEqual([['epc', false]]);
	bookInfo.emit('stable');
	finish.resolve({ success: true, epc: 'epc', tagType: 'DE290', secured: false });
	await vi.advanceTimersByTimeAsync(0);
	expect(bookInfo.rows[0]).toMatchObject({ securityStatus: 'synced', item: { rawSecured: true } });

	bookInfo.emit('stable', { ...tag, rawSecured: false });
	expect(bookInfo.rows[0]).toMatchObject({ securityStatus: 'synced', item: { rawSecured: false } });
	expect(bookInfo.reader.writeNotificationSecurity).toHaveBeenCalledOnce();
	expect(bookInfo.lms.borrowItem).not.toHaveBeenCalled();
	expect(bookInfo.lms.returnItem).not.toHaveBeenCalled();
	bookInfo.dispose();
});

it.each([
	['rejected', () => Promise.resolve({ success: false })],
	['failed', () => Promise.reject(new Error('private reader details'))],
	['unconfirmed', () => Promise.resolve({ success: true })],
	[
		'unconfirmed',
		() => Promise.resolve({ success: true, epc: 'epc', tagType: 'DE290', secured: true })
	]
] as const)(
	'keeps a %s update visible and allows a retry only after lift',
	async (status, reply) => {
		vi.useFakeTimers();
		const bookInfo = setup({ mode: 'sync' });
		bookInfo.reader.writeNotificationSecurity.mockImplementationOnce(reply);
		bookInfo.lms.getItem.mockResolvedValue({ barcode: '000042', loanEvidence: 'on-loan' });
		bookInfo.emit('stable');
		await vi.advanceTimersByTimeAsync(0);
		const key = bookInfo.rows[0].key;
		expect(bookInfo.rows[0].securityStatus).toBe(status);
		expect(bookInfo.log.mock.lastCall).toEqual([
			{ ...origin, observed: 'secured', expected: 'unsecured', outcome: status }
		]);

		await vi.advanceTimersByTimeAsync(30_000);
		bookInfo.emit('unstable');
		bookInfo.emit('stable');
		bookInfo.emit('updated', { ...tag, rawSecured: false });
		bookInfo.unavailable();
		expect(bookInfo.rows[0]).toMatchObject({ key, securityStatus: status });
		bookInfo.emit('stable');
		await vi.advanceTimersByTimeAsync(0);
		expect(bookInfo.rows[0].securityStatus).toBe(status);
		expect(bookInfo.reader.writeNotificationSecurity).toHaveBeenCalledOnce();

		bookInfo.emit('removed');
		expect(bookInfo.rows).toEqual([]);
		bookInfo.emit('stable');
		await vi.advanceTimersByTimeAsync(0);
		expect(bookInfo.rows[0]).toMatchObject({ securityStatus: 'synced' });
		expect(bookInfo.rows[0].key).not.toBe(key);
		expect(bookInfo.reader.writeNotificationSecurity).toHaveBeenCalledTimes(2);
		bookInfo.dispose();
	}
);

it.each([
	['receipt', 'new', 'old'],
	['receipt', 'old', 'new'],
	['old', 'receipt', 'new'],
	['new', 'old', 'receipt']
] as const)('keeps the correction on a rewritten EPC across %s → %s → %s', async (...order) => {
	vi.useFakeTimers();
	const bookInfo = setup({ mode: 'sync' });
	const item = { ...tag, tagType: 'DE290Tag', rawSecured: false };
	const updated = { ...item, id: 'secured-epc', rawSecured: true };
	const finish = Promise.withResolvers<unknown>();
	bookInfo.lms.getItem.mockResolvedValue({
		barcode: '000042',
		loanEvidence: 'not-on-loan',
		title: 'Original card'
	});
	bookInfo.reader.writeNotificationSecurity.mockReturnValueOnce(finish.promise);
	bookInfo.emit('stable', item);
	await vi.advanceTimersByTimeAsync(0);
	const key = bookInfo.rows[0].key;
	bookInfo.onChange.mockClear();
	for (const event of order) {
		if (event === 'receipt')
			finish.resolve({ success: true, epc: updated.id, tagType: item.tagType, secured: true });
		else if (event === 'new') bookInfo.emit('stable', updated);
		else bookInfo.emit('removed', item);
		await vi.advanceTimersByTimeAsync(0);
	}
	for (const [rows] of bookInfo.onChange.mock.calls) {
		expect(rows).toContainEqual(
			expect.objectContaining({
				key,
				lookup: expect.objectContaining({
					loading: false,
					mediaItem: expect.objectContaining({ title: 'Original card' })
				})
			})
		);
	}
	expect(bookInfo.rows).toMatchObject([{ key, item: updated, securityStatus: 'synced' }]);
	bookInfo.emit('stable', { ...updated, rawSecured: false });
	await vi.advanceTimersByTimeAsync(0);
	expect(bookInfo.rows[0].securityStatus).toBe('unconfirmed');
	expect(bookInfo.reader.writeNotificationSecurity.mock.calls).toEqual([['epc', true]]);
	bookInfo.emit('removed', updated);
	expect(bookInfo.rows).toEqual([]);
	bookInfo.emit('stable', { ...updated, rawSecured: false });
	await vi.advanceTimersByTimeAsync(0);
	expect(bookInfo.reader.writeNotificationSecurity.mock.calls).toEqual([
		['epc', true],
		['secured-epc', true]
	]);
	bookInfo.dispose();
});

it('lets the card disappear if the original EPC is lifted without a confirmed replacement', async () => {
	vi.useFakeTimers();
	const bookInfo = setup({ mode: 'sync' });
	const finish = Promise.withResolvers<unknown>();
	bookInfo.reader.writeNotificationSecurity.mockReturnValueOnce(finish.promise);
	bookInfo.lms.getItem.mockResolvedValue({ barcode: '000042', loanEvidence: 'on-loan' });
	bookInfo.emit('stable');
	await vi.advanceTimersByTimeAsync(0);
	const key = bookInfo.rows[0].key;

	bookInfo.emit('removed');
	expect(bookInfo.rows).toMatchObject([{ key, securityStatus: 'syncing' }]);
	await vi.advanceTimersByTimeAsync(1_000);
	expect(bookInfo.rows).toEqual([]);
	expect(bookInfo.reader.writeNotificationSecurity).toHaveBeenCalledOnce();
	bookInfo.dispose();
});

it.each(['outage', 'missing state'] as const)(
	'keeps an unconfirmed correction on a known replacement EPC after %s',
	async (reason) => {
		vi.useFakeTimers();
		const bookInfo = setup({ mode: 'sync' });
		const finish = Promise.withResolvers<unknown>();
		const replacement = { ...tag, id: 'rewritten' };
		bookInfo.lms.getItem.mockResolvedValue({ barcode: '000042', loanEvidence: 'on-loan' });
		bookInfo.reader.writeNotificationSecurity.mockReturnValueOnce(finish.promise);
		bookInfo.emit('stable');
		await vi.advanceTimersByTimeAsync(0);
		bookInfo.emit('removed');
		if (reason === 'outage') bookInfo.unavailable();
		finish.resolve({
			success: true,
			epc: replacement.id,
			tagType: 'DE290',
			secured: reason === 'outage' ? false : undefined
		});
		await vi.advanceTimersByTimeAsync(0);
		bookInfo.emit('stable', replacement);
		await vi.advanceTimersByTimeAsync(0);
		expect(bookInfo.rows[0].securityStatus).toBe('unconfirmed');
		expect(bookInfo.reader.writeNotificationSecurity).toHaveBeenCalledOnce();
		bookInfo.dispose();
	}
);

it('does not transfer a correction hold to a different tag with the same barcode', async () => {
	vi.useFakeTimers();
	const bookInfo = setup({ mode: 'sync' });
	const other = { ...tag, id: 'second-tag', rawSecured: false };
	bookInfo.lms.getItem.mockResolvedValue({ barcode: '000042', loanEvidence: 'on-loan' });
	bookInfo.reader.writeNotificationSecurity.mockResolvedValueOnce({ success: false });
	bookInfo.emit('stable');
	await vi.advanceTimersByTimeAsync(0);
	bookInfo.emit('stable', other);
	bookInfo.emit('removed');
	bookInfo.emit('stable');
	bookInfo.emit('removed', other);
	await vi.advanceTimersByTimeAsync(0);
	expect(bookInfo.rows[0].securityStatus).toBe('synced');
	expect(bookInfo.reader.writeNotificationSecurity.mock.calls).toEqual([
		['epc', false],
		['epc', false]
	]);
	bookInfo.dispose();
});

it('updates profile-dependent metadata without rearming a correction', async () => {
	vi.useFakeTimers();
	const bookInfo = setup({ mode: 'sync' });
	bookInfo.lms.getItem.mockResolvedValue({
		barcode: '000042',
		loanEvidence: 'on-loan',
		title: 'Before'
	});
	bookInfo.reader.writeNotificationSecurity.mockResolvedValueOnce({ success: false });
	bookInfo.emit('stable');
	await vi.advanceTimersByTimeAsync(0);
	const key = bookInfo.rows[0].key;
	bookInfo.lms.getItem.mockResolvedValue({
		barcode: '000042',
		loanEvidence: 'on-loan',
		title: 'After'
	});
	bookInfo.refresh();
	await vi.advanceTimersByTimeAsync(0);
	expect(bookInfo.rows[0]).toMatchObject({
		key,
		securityStatus: 'rejected',
		lookup: { mediaItem: { title: 'After' } }
	});
	expect(bookInfo.reader.writeNotificationSecurity).toHaveBeenCalledOnce();
	bookInfo.dispose();
});

it('retains an interrupted correction on screen without trusting a late receipt', async () => {
	vi.useFakeTimers();
	const bookInfo = setup({ mode: 'sync' });
	const finish = Promise.withResolvers<unknown>();
	bookInfo.lms.getItem.mockResolvedValue({ barcode: '000042', loanEvidence: 'on-loan' });
	bookInfo.reader.writeNotificationSecurity.mockReturnValueOnce(finish.promise);
	bookInfo.emit('stable');
	await vi.advanceTimersByTimeAsync(0);
	bookInfo.unavailable();
	expect(bookInfo.rows[0]).toMatchObject({ securityStatus: 'unconfirmed' });
	bookInfo.emit('stable');
	finish.resolve({ success: true, epc: 'epc', tagType: 'DE290', secured: false });
	await vi.advanceTimersByTimeAsync(0);
	expect(bookInfo.rows[0].securityStatus).toBe('unconfirmed');
	expect(bookInfo.reader.writeNotificationSecurity).toHaveBeenCalledOnce();
	bookInfo.dispose();
});

it('does not show a late rewritten-EPC receipt after that EPC has also left', async () => {
	vi.useFakeTimers();
	const bookInfo = setup({ mode: 'sync' });
	const finish = Promise.withResolvers<unknown>();
	const rewritten = { ...tag, id: 'new-epc', rawSecured: false };
	bookInfo.lms.getItem.mockResolvedValue({ barcode: '000042', loanEvidence: 'on-loan' });
	bookInfo.reader.writeNotificationSecurity.mockReturnValueOnce(finish.promise);
	bookInfo.emit('stable');
	await vi.advanceTimersByTimeAsync(0);
	bookInfo.emit('removed');
	bookInfo.emit('stable', rewritten);
	bookInfo.emit('removed', rewritten);
	bookInfo.emit('stable', rewritten);
	finish.resolve({ success: true, epc: rewritten.id, tagType: 'DE290', secured: false });
	await vi.advanceTimersByTimeAsync(0);
	expect(bookInfo.rows[0].securityStatus).toBe('match');
	expect(bookInfo.reader.writeNotificationSecurity).toHaveBeenCalledOnce();
	bookInfo.dispose();
});

it('does not apply an old result to a new presentation or block its independent correction', async () => {
	vi.useFakeTimers();
	const bookInfo = setup({ mode: 'sync' });
	const first = Promise.withResolvers<unknown>();
	const second = Promise.withResolvers<unknown>();
	bookInfo.reader.writeNotificationSecurity
		.mockReturnValueOnce(first.promise)
		.mockReturnValueOnce(second.promise);
	bookInfo.lms.getItem.mockResolvedValue({ barcode: '000042', loanEvidence: 'on-loan' });
	bookInfo.emit('stable');
	await vi.advanceTimersByTimeAsync(0);
	bookInfo.emit('removed');
	bookInfo.emit('stable');
	await vi.advanceTimersByTimeAsync(0);
	expect(bookInfo.reader.writeNotificationSecurity).toHaveBeenCalledOnce();
	first.resolve({ success: true, epc: 'epc', tagType: 'DE290', secured: false });
	await vi.advanceTimersByTimeAsync(0);
	expect(bookInfo.rows[0].securityStatus).toBe('syncing');
	expect(bookInfo.reader.writeNotificationSecurity).toHaveBeenCalledTimes(2);
	second.resolve({ success: false });
	await vi.advanceTimersByTimeAsync(0);
	expect(bookInfo.rows[0].securityStatus).toBe('rejected');
	bookInfo.dispose();
});

it.each([
	'lift',
	'replace',
	'unstable',
	'disconnected',
	'navigation',
	'expired',
	'ambiguous',
	'now matches'
] as const)(
	'will not dispatch after reader revalidation if the presentation is %s',
	async (change) => {
		vi.useFakeTimers();
		let current = true;
		const bookInfo = setup({ mode: 'sync', isCurrent: () => current });
		bookInfo.lms.getItem.mockImplementation(async (barcode) => ({
			barcode,
			loanEvidence: barcode === '000042' ? 'on-loan' : 'unknown'
		}));
		const ready = Promise.withResolvers<boolean>();
		bookInfo.reader.isNotificationReady.mockReturnValue(ready.promise);
		bookInfo.emit('stable');
		await vi.advanceTimersByTimeAsync(0);
		expect(bookInfo.rows[0].securityStatus).toBe('syncing');
		switch (change) {
			case 'lift':
				bookInfo.emit('removed');
				break;
			case 'replace':
				bookInfo.emit('updated', { ...tag, mediaId: '000043' });
				break;
			case 'unstable':
				bookInfo.emit('unstable');
				break;
			case 'disconnected':
				bookInfo.unavailable();
				break;
			case 'navigation':
				current = false;
				break;
			case 'expired':
				await vi.advanceTimersByTimeAsync(30_000);
				break;
			case 'ambiguous':
				bookInfo.emit('added', { ...tag, id: 'other-epc' });
				break;
			case 'now matches':
				bookInfo.emit('updated', { ...tag, rawSecured: false });
				break;
		}
		ready.resolve(true);
		await vi.advanceTimersByTimeAsync(0);
		expect(bookInfo.reader.writeNotificationSecurity).not.toHaveBeenCalled();
		bookInfo.dispose();
	}
);

it('leaves a ready-looking tag alone when the originating listener is not connected', async () => {
	vi.useFakeTimers();
	const bookInfo = setup({ mode: 'sync' });
	bookInfo.lms.getItem.mockResolvedValue({ barcode: '000042', loanEvidence: 'on-loan' });
	bookInfo.reader.isNotificationReady.mockResolvedValue(false);
	bookInfo.emit('stable');
	await vi.advanceTimersByTimeAsync(0);
	bookInfo.emit('stable');
	expect(bookInfo.rows[0].securityStatus).toBe('not-ready');
	expect(bookInfo.reader.isNotificationReady).toHaveBeenCalledOnce();
	expect(bookInfo.reader.writeNotificationSecurity).not.toHaveBeenCalled();
	bookInfo.dispose();
});

it.each([
	[
		{ ...tag, secured: true, rawSecured: undefined },
		{ barcode: '000042', loanEvidence: 'on-loan' }
	],
	[tag, { barcode: '000042', loanEvidence: 'unknown' }],
	[tag, { barcode: 'different-barcode', loanEvidence: 'on-loan' }]
] as const)('does not sync unknown raw security or Alma evidence (%#)', async (item, evidence) => {
	vi.useFakeTimers();
	const bookInfo = setup({ mode: 'sync' });
	bookInfo.lms.getItem.mockResolvedValue(evidence);
	bookInfo.emit('stable', item);
	await vi.advanceTimersByTimeAsync(0);
	expect(bookInfo.rows[0].securityStatus).toBe('unknown');
	expect(bookInfo.reader.isNotificationReady).not.toHaveBeenCalled();
	expect(bookInfo.reader.writeNotificationSecurity).not.toHaveBeenCalled();
	bookInfo.dispose();
});

it('does not use the display evidence if the write-time lookup no longer confirms it', async () => {
	vi.useFakeTimers();
	const bookInfo = setup({ mode: 'sync' });
	bookInfo.lms.getItem
		.mockResolvedValueOnce({ barcode: '000042', loanEvidence: 'on-loan' })
		.mockResolvedValueOnce({ barcode: '000042', loanEvidence: 'unknown' });
	bookInfo.emit('stable');
	await vi.advanceTimersByTimeAsync(0);
	expect(bookInfo.rows[0].securityStatus).toBe('unknown');
	expect(bookInfo.reader.writeNotificationSecurity).not.toHaveBeenCalled();
	bookInfo.dispose();
});

it('shows metadata-only cards without using sync evidence in off mode', async () => {
	vi.useFakeTimers();
	const bookInfo = setup({ mode: 'off' });
	bookInfo.emit('stable');
	expect(bookInfo.rows).toEqual([]);
	bookInfo.emit('added');
	bookInfo.emit('stable');
	await vi.advanceTimersByTimeAsync(0);
	expect(bookInfo.rows).toEqual([{ item: tag, key: 'epc' }]);
	expect(bookInfo.lms.getItem).not.toHaveBeenCalled(); // The card owns its ordinary lookup.
	expect(bookInfo.reader.isNotificationReady).not.toHaveBeenCalled();
	expect(bookInfo.reader.writeNotificationSecurity).not.toHaveBeenCalled();
	bookInfo.dispose();
});

it('shares a fresh lookup for display and comparison, updates on raw reader changes and logs one distinct discrepancy without writing', async () => {
	vi.useFakeTimers();
	const bookInfo = setup();
	bookInfo.lms.getItem.mockResolvedValue({
		barcode: '000042',
		title: 'Private item title',
		loanEvidence: 'on-loan'
	});
	bookInfo.emit('added');
	bookInfo.emit('stable');
	expect(bookInfo.rows[0].securityStatus).toBe('checking');
	await vi.advanceTimersByTimeAsync(0);
	expect(bookInfo.rows[0]).toMatchObject({
		securityStatus: 'mismatch',
		lookup: { mediaItem: { title: 'Private item title' } }
	});
	const key = bookInfo.rows[0].key;

	bookInfo.emit('updated', { ...tag, rawSecured: false });
	expect(bookInfo.rows[0].securityStatus).toBe('match');
	bookInfo.emit('updated', { ...tag, secured: true, rawSecured: undefined });
	expect(bookInfo.rows[0].securityStatus).toBe('unknown');
	bookInfo.emit('updated');
	bookInfo.emit('stable');
	expect(bookInfo.rows[0]).toMatchObject({
		key,
		item: { rawSecured: true },
		securityStatus: 'mismatch'
	});
	expect(bookInfo.lms.getItem.mock.calls).toEqual([['000042', true]]);
	expect(bookInfo.log.mock.calls).toEqual([
		[{ ...origin, observed: 'secured', expected: 'unsecured', outcome: 'observed-only' }]
	]);
	expect(bookInfo.reader.secure).not.toHaveBeenCalled();
	expect(bookInfo.reader.unsecure).not.toHaveBeenCalled();
	expect(bookInfo.reader.writeNotificationSecurity).not.toHaveBeenCalled();
	expect(bookInfo.lms.borrowItem).not.toHaveBeenCalled();
	expect(bookInfo.lms.returnItem).not.toHaveBeenCalled();
	bookInfo.dispose();
});

it('does not compare a new identity or re-presentation using old results', async () => {
	vi.useFakeTimers();
	const bookInfo = setup();
	const finish: Array<(item: MediaItem) => void> = [];
	bookInfo.lms.getItem.mockImplementation(() => new Promise((resolve) => finish.push(resolve)));

	// Also exercise readers that reuse and mutate one event object.
	const reused = { ...tag };
	bookInfo.emit('added', reused);
	reused.mediaId = '000043';
	bookInfo.emit('updated', reused);
	bookInfo.emit('removed', reused);
	expect(bookInfo.rows).toEqual([]);
	bookInfo.emit('added', reused);

	finish[0]({ barcode: '000042', loanEvidence: 'on-loan' });
	finish[1]({ barcode: '000043', loanEvidence: 'on-loan' });
	await vi.advanceTimersByTimeAsync(0);
	expect(bookInfo.rows[0].securityStatus).toBe('checking');
	expect(bookInfo.log).not.toHaveBeenCalled();
	finish[2]({ barcode: '000043', loanEvidence: 'not-on-loan' });
	await vi.advanceTimersByTimeAsync(0);
	expect(bookInfo.rows[0].securityStatus).toBe('match');
	expect(bookInfo.lms.getItem.mock.calls).toEqual([
		['000042', true],
		['000043', true],
		['000043', true]
	]);
	bookInfo.dispose();
});

it('expires evidence without polling or removing the displayed item', async () => {
	vi.useFakeTimers();
	const bookInfo = setup();
	bookInfo.lms.getItem.mockResolvedValue({ barcode: '000042', loanEvidence: 'not-on-loan' });
	bookInfo.emit('added');
	await vi.advanceTimersByTimeAsync(0);
	expect(bookInfo.rows[0].securityStatus).toBe('match');

	await vi.advanceTimersByTimeAsync(30_000);
	bookInfo.emit('updated', { ...tag, rawSecured: false });
	expect(bookInfo.rows[0]).toMatchObject({
		securityStatus: 'unknown',
		lookup: { mediaItem: { barcode: '000042' } }
	});
	expect(bookInfo.lms.getItem).toHaveBeenCalledOnce();
	expect(bookInfo.log).not.toHaveBeenCalled();
	bookInfo.dispose();
});

it('drops pending observations on transport loss and stops monitoring on disposal', async () => {
	vi.useFakeTimers();
	const bookInfo = setup();
	const finish: Array<(item: MediaItem) => void> = [];
	bookInfo.lms.getItem.mockImplementation(() => new Promise((resolve) => finish.push(resolve)));

	bookInfo.emit('added');
	await vi.advanceTimersByTimeAsync(30_000);
	expect(bookInfo.rows[0].securityStatus).toBe('unknown');
	bookInfo.unavailable();
	expect(bookInfo.rows).toEqual([]);
	bookInfo.emit('added');
	finish[0]({ barcode: '000042', loanEvidence: 'on-loan' });
	await vi.advanceTimersByTimeAsync(0);
	expect(bookInfo.rows[0].securityStatus).toBe('checking');

	bookInfo.dispose();
	finish[1]({ barcode: '000042', loanEvidence: 'on-loan' });
	await vi.advanceTimersByTimeAsync(0);
	expect(bookInfo.unsubscribe).toHaveBeenCalledOnce();
	expect(bookInfo.log).not.toHaveBeenCalled();
});

it.each([
	['ISO', origin, true, { ...tag, tagType: 'ISO28560' }],
	['unrecognized format', origin, true, { ...tag, tagType: 'Raw' }],
	['HF', origin, true, { ...tag, tagType: 'DE361' }],
	['no decoded identity', origin, true, { ...tag, mediaId: undefined }],
	['generic HTTP reader', { ...origin, middlewareType: 'http' }, true, tag],
	['unbound reader', { ...origin, readerId: null }, true, tag],
	['non-Alma LMS', origin, false, tag]
])(
	'keeps metadata available without comparing unsupported cases: %s',
	async (_label, readerOrigin, alma, item) => {
		vi.useFakeTimers();
		const bookInfo = setup({ readerOrigin, alma, mode: 'sync' });
		bookInfo.lms.getItem.mockResolvedValue({
			barcode: item.mediaId ?? item.id,
			title: 'Test title',
			loanEvidence: 'on-loan'
		});
		bookInfo.emit('stable', item);
		await vi.advanceTimersByTimeAsync(0);

		expect(bookInfo.lms.getItem).toHaveBeenCalledWith(item.mediaId ?? item.id, false);
		expect(bookInfo.rows[0]).toMatchObject({
			securityStatus: 'unknown',
			lookup: { mediaItem: { title: 'Test title' } }
		});
		expect(bookInfo.log).not.toHaveBeenCalled();
		expect(bookInfo.reader.writeNotificationSecurity).not.toHaveBeenCalled();
		bookInfo.dispose();
	}
);

it('reports failed or unconfirmed evidence as unknown even when the display has a loan badge', async () => {
	vi.useFakeTimers();
	const bookInfo = setup();
	bookInfo.lms.getItem
		.mockRejectedValueOnce(new Error('Unreachable'))
		.mockResolvedValueOnce({ barcode: '000042', process_type: 'LOAN', loanEvidence: 'unknown' });
	bookInfo.emit('added');
	await vi.advanceTimersByTimeAsync(0);
	expect(bookInfo.rows[0]).toMatchObject({
		securityStatus: 'unknown',
		lookup: { mediaItem: null }
	});

	bookInfo.rows[0].lookup?.reload();
	bookInfo.rows[0].lookup?.reload();
	await vi.advanceTimersByTimeAsync(0);
	expect(bookInfo.rows[0].securityStatus).toBe('unknown');
	expect(bookInfo.lms.getItem).toHaveBeenCalledTimes(2);
	expect(bookInfo.log).not.toHaveBeenCalled();
	bookInfo.dispose();
});
