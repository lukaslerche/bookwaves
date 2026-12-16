import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

let AlmaLMS: typeof import('./alma.js').AlmaLMS;
let directory: string;
beforeAll(async () => {
	directory = mkdtempSync(join(tmpdir(), 'bookwaves-alma-'));
	const config = join(directory, 'config.yaml');
	writeFileSync(config, 'lms:\n  type: mock\nmiddleware_instances: []\n');
	vi.stubEnv('CONFIG_FILE_PATH', config);
	({ AlmaLMS } = await import('./alma.js'));
});
afterEach(() => vi.unstubAllGlobals());
afterAll(() => {
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

const dueDate = '2026-12-10T14:00:00.000Z';
const observeWithEvidence = { includeLoanEvidence: true };

function itemResponse(fields: Record<string, unknown> = {}) {
	return Response.json({
		bib_data: { title: 'Test title', mms_id: 'M1' },
		holding_data: { holding_id: 'H1' },
		item_data: {
			pid: 'I1',
			barcode: '000042',
			library: { value: 'LIB', desc: 'Library' },
			location: { value: 'STACK', desc: 'Stacks' },
			base_status: { value: '1', desc: 'In place' },
			...fields
		}
	});
}

it('adds explicit ordinary-loan evidence to an expanded Alma item lookup only when requested', async () => {
	const fetch = vi.fn<(input: string) => Promise<Response>>(async () =>
		itemResponse({
			base_status: { value: '0', desc: 'Not in place' },
			process_type: { value: 'LOAN' },
			due_date: dueDate
		})
	);
	vi.stubGlobal('fetch', fetch);
	const alma = new AlmaLMS({ apiKey: 'test-only', apiUrl: 'http://alma.test/' });

	expect(await alma.getItem('000042', undefined, observeWithEvidence)).toMatchObject({
		barcode: '000042',
		loanEvidence: 'on-loan'
	});
	expect(await alma.getItem('000042')).not.toHaveProperty('loanEvidence');
	expect(fetch.mock.calls.map(([url]) => new URL(url).searchParams.get('expand'))).toEqual([
		'due_date',
		null
	]);
});

it('still returns item metadata when Alma rejects optional pre-scan loan evidence', async () => {
	const fetch = vi
		.fn<(input: string) => Promise<Response>>()
		.mockResolvedValueOnce(new Response(null, { status: 400 }))
		.mockResolvedValueOnce(itemResponse());
	vi.stubGlobal('fetch', fetch);
	const alma = new AlmaLMS({ apiKey: 'test-only', apiUrl: 'http://alma.test/' });

	const item = await alma.getItem('000042', undefined, {
		includeLoanEvidence: true,
		allowMetadataFallback: true
	});
	expect(item?.barcode).toBe('000042');
	expect(item).not.toHaveProperty('loanEvidence');
	expect(fetch.mock.calls.map(([url]) => new URL(url).searchParams.get('expand'))).toEqual([
		'due_date',
		null
	]);
});

it('keeps observe-mode metadata lookup diagnostics free of item details without expanding the request', async () => {
	const { logger } = await import('#lib/server/logger.js');
	const trace = vi.spyOn(logger, 'trace');
	const error = vi.spyOn(logger, 'error');
	const requests = vi
		.fn<(input: string) => Promise<Response>>()
		.mockImplementationOnce(async () => itemResponse())
		.mockResolvedValueOnce(new Response(null, { status: 404 }));
	vi.stubGlobal('fetch', requests);
	const alma = new AlmaLMS({ apiKey: 'test-only', apiUrl: 'http://alma.test/' });
	const observeMetadata = { includeLoanEvidence: false };
	try {
		expect(await alma.getItem('000042', undefined, observeMetadata)).toMatchObject({
			title: 'Test title'
		});
		await expect(alma.getItem('000042', undefined, observeMetadata)).rejects.toThrow();
		expect(requests.mock.calls.map(([url]) => new URL(url).searchParams.get('expand'))).toEqual([
			null,
			null
		]);
		expect(trace).not.toHaveBeenCalled();
		expect(error.mock.calls).toEqual([[{ status: 404 }, 'Failed to fetch item from Alma']]);
	} finally {
		trace.mockRestore();
		error.mockRestore();
	}
});

it.each([
	['explicit empty due date', { due_date: '' }, 'not-on-loan'],
	['returned item with no due-date field', { process_type: { value: '' } }, 'not-on-loan'],
	['omitted due date with no process field', {}, 'not-on-loan'],
	[
		'omitted due date on an item not in place',
		{ base_status: { value: '0', desc: 'Not in place' } },
		'unknown'
	],
	['omitted due date with an active process', { process_type: { value: 'LOAN' } }, 'unknown'],
	['omitted due date with a different barcode', { barcode: 'OTHER' }, 'unknown'],
	['null due date', { due_date: null }, 'unknown'],
	[
		'empty date contradicting loan code',
		{ due_date: '', process_type: { value: 'LOAN' } },
		'unknown'
	],
	['populated date contradicting in-place code', { due_date: dueDate }, 'unknown'],
	['different barcode', { due_date: '', barcode: 'OTHER' }, 'unknown'],
	['no returned barcode', { due_date: '', barcode: undefined }, 'unknown'],
	['unrecognized process', { due_date: '', process_type: { desc: 'Unknown' } }, 'unknown']
])('requires explicit non-contradictory evidence: %s', async (_label, fields, expected) => {
	vi.stubGlobal('fetch', async () => itemResponse(fields));
	const alma = new AlmaLMS({ apiKey: 'test-only', apiUrl: 'http://alma.test/' });
	expect((await alma.getItem('000042', undefined, observeWithEvidence))?.loanEvidence).toBe(
		expected
	);
});

it.each([
	['normal date without a process code', undefined, dueDate, 'on-loan'],
	['lost item', 'LOST_LOAN', dueDate, 'unknown'],
	['claimed returned', 'CLAIM_RETURNED', dueDate, 'unknown'],
	['malformed due date', 'LOAN', 'not a date', 'unknown'],
	['impossible day', 'LOAN', '2026-02-30T00:00:00Z', 'unknown'],
	['impossible time', 'LOAN', '2026-02-27T24:00:00Z', 'unknown']
])(
	'does not treat a populated due date as sufficient: %s',
	async (_label, process, date, expected) => {
		vi.stubGlobal('fetch', async () =>
			itemResponse({
				base_status: { value: '0', desc: 'Not in place' },
				process_type: process ? { value: process } : undefined,
				due_date: date
			})
		);
		const alma = new AlmaLMS({ apiKey: 'test-only', apiUrl: 'http://alma.test/' });
		expect((await alma.getItem('000042', undefined, observeWithEvidence))?.loanEvidence).toBe(
			expected
		);
	}
);
