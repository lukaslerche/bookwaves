import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FeigRFIDReader } from './feig';

vi.mock('$app/env', () => ({ browser: true }));

const listeners = new Map<string, EventListener>();
const eventSource = {
	addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
		listeners.set(type, listener as EventListener);
	},
	close() {}
};

beforeEach(() => {
	vi.stubGlobal('window', {});
	vi.stubGlobal(
		'EventSource',
		class FakeEventSource {
			static OPEN = 1;
			readyState = FakeEventSource.OPEN;
			addEventListener = eventSource.addEventListener;
			close = eventSource.close;
		}
	);
});

afterEach(() => {
	listeners.clear();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it('serializes inventory fallback and discards a late poll after stopping', async () => {
	vi.useFakeTimers();
	vi.stubGlobal('EventSource', undefined);
	const pending: Array<(response: Response) => void> = [];
	const fetch = vi.fn(() => new Promise<Response>((resolve) => pending.push(resolve)));
	vi.stubGlobal('fetch', fetch);

	const reader = new FeigRFIDReader({ baseUrl: 'http://feig.test', readerName: 'reader1' });
	const stop = reader.startMonitoring(vi.fn(), vi.fn());
	await vi.advanceTimersByTimeAsync(4000);
	expect(fetch).toHaveBeenCalledOnce();
	stop();

	const onNext = vi.fn();
	const stopNext = reader.startMonitoring(onNext, vi.fn());
	await vi.advanceTimersByTimeAsync(2000);
	pending[1](Response.json({ success: true, message: '', tagCount: 0 }));
	pending[0](
		Response.json({
			success: true,
			message: '',
			tagCount: 1,
			tags: [
				{ epc: 'tag-1', mediaId: '000042', tagType: 'DE290', secured: true, pc: '', rssiValues: [] }
			]
		})
	);
	await vi.advanceTimersByTimeAsync(0);
	expect(onNext).not.toHaveBeenCalled();
	stopNext();
});

it('checks the bound notification listener and posts a security update only to that reader', async () => {
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(
			Response.json({
				success: true,
				sessions: [
					{ readerName: 'other', isConnected: true },
					{ readerName: 'pad', isConnected: false }
				]
			})
		)
		.mockResolvedValueOnce(
			Response.json({ success: true, sessions: [{ readerName: 'pad', isConnected: true }] })
		)
		.mockResolvedValueOnce(
			Response.json({ success: true, epc: 'new epc', tagType: 'BRTag', secured: false })
		);
	vi.stubGlobal('fetch', fetch);
	const reader = new FeigRFIDReader({ baseUrl: 'http://feig.test', readerName: 'pad' });
	const stop = reader.startMonitoring(vi.fn());
	expect(await reader.isNotificationReady()).toBe(false);
	expect(await reader.isNotificationReady()).toBe(true);
	expect(await reader.writeNotificationSecurity('old epc', false)).toEqual({
		success: true,
		epc: 'new epc',
		tagType: 'BRTag',
		secured: false
	});
	stop();
	expect(await reader.isNotificationReady()).toBe(false);
	expect(await reader.writeNotificationSecurity('old epc', false)).toEqual({ success: false });
	expect(fetch.mock.calls).toEqual([
		['http://feig.test/notification/status', { cache: 'no-store', redirect: 'error' }],
		['http://feig.test/notification/status', { cache: 'no-store', redirect: 'error' }],
		[
			'http://feig.test/notification/unsecure/pad?tagId=old%20epc&epc=old%20epc',
			{ method: 'POST', redirect: 'error' }
		]
	]);
});

it.each([
	new Response('Bad Gateway', { status: 502 }),
	Response.json({ success: false }, { status: 502 })
])('does not classify a gateway failure as a reader rejection (%#)', async (response) => {
	vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
	const reader = new FeigRFIDReader({ baseUrl: 'http://feig.test', readerName: 'pad' });
	const stop = reader.startMonitoring(vi.fn());
	expect((await reader.writeNotificationSecurity('epc', false)).success).toBeUndefined();
	stop();
});

describe('Feig notification stream', () => {
	it('delivers changes in readiness even when the other tag fields stay the same', () => {
		const reader = new FeigRFIDReader({ baseUrl: 'http://feig.test', readerName: 'reader1' });
		const onEvent = vi.fn();
		reader.startMonitoring(onEvent);

		for (const stable of [true, false, false, true]) {
			listeners.get('tag')?.(
				new MessageEvent('tag', {
					data: JSON.stringify({
						readerName: 'reader1',
						eventType: 'TAG_EVENT',
						tagId: 'tag-1',
						stable
					})
				})
			);
		}

		expect(onEvent.mock.calls.map(([event]) => [event.type, event.item.stable])).toEqual([
			['added', true],
			['updated', false],
			['updated', true]
		]);
	});

	it('distinguishes fresh security observations from display fallback and invalidates presence on stream loss', () => {
		const reader = new FeigRFIDReader({ baseUrl: 'http://feig.test', readerName: 'reader1' });
		const onEvent = vi.fn();
		const onUnavailable = vi.fn();
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const stop = reader.startMonitoring(onEvent, onUnavailable);
		const send = (payload: Record<string, unknown> = {}) => {
			listeners.get('tag')?.(
				new MessageEvent('tag', {
					data: JSON.stringify({
						readerName: 'reader1',
						tagId: 'tag-1',
						mediaId: '000042',
						tagType: 'DE290',
						secured: true,
						...payload
					})
				})
			);
		};

		send();
		send({ secured: null });
		send({ readerName: 'reader2', secured: false });
		send();
		listeners.get('error')?.(new Event('error'));
		send();
		stop();
		warn.mockRestore();

		expect(onUnavailable).toHaveBeenCalledOnce();
		expect(
			onEvent.mock.calls.map(([{ type, item }]) => [type, item.secured, item.rawSecured])
		).toEqual([
			['added', true, true],
			['updated', true, undefined],
			['updated', true, true],
			['added', true, true]
		]);
	});

	it('delivers backend tag events with nullable fields and no RSSI', () => {
		const reader = new FeigRFIDReader({ baseUrl: 'http://feig.test', readerName: 'reader1' });
		const onEvent = vi.fn();
		reader.startMonitoring(onEvent);

		const backendPayload = {
			readerName: 'reader1',
			timestamp: '2026-10-22T11:23:50.754Z',
			eventType: 'TAG_EVENT',
			epc: 'tag-1',
			tagId: 'tag-1',
			tagType: null,
			mediaId: null,
			secured: null,
			pc: null,
			rssiValues: [],
			readerTimestamp: null,
			hfBlockSize: null,
			hfBlockCount: null,
			hfBlocksHex: null,
			stable: false,
			seenCount: 1,
			presenceDurationMs: 0,
			bestRssi: null
		};
		expect(listeners.has('tag')).toBe(true);
		listeners.get('tag')?.(new MessageEvent('tag', { data: JSON.stringify(backendPayload) }));

		expect(onEvent).toHaveBeenCalledWith({
			type: 'added',
			item: expect.objectContaining({ id: 'tag-1', rssi: -50 })
		});
	});
});
