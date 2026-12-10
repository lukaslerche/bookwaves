import { afterEach, describe, expect, it, vi } from 'vitest';
import { FeigRFIDReader } from './feig';

vi.mock('$app/env', () => ({ browser: true }));

vi.stubGlobal('window', {});

const listeners = new Map<string, EventListener>();
const eventSource = {
	addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
		listeners.set(type, listener as EventListener);
	},
	close() {}
};

vi.stubGlobal(
	'EventSource',
	class FakeEventSource {
		addEventListener = eventSource.addEventListener;
		close = eventSource.close;
	}
);

afterEach(() => {
	listeners.clear();
	vi.clearAllMocks();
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
