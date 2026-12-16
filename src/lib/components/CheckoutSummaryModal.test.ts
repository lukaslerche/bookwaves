import { render } from 'svelte/server';
import { expect, it } from 'vitest';
import { paraglideMiddleware } from '#lib/paraglide/server.js';
import type { SessionItem } from '#lib/stores/checkout-session.js';
import CheckoutSummaryModal from './CheckoutSummaryModal.svelte';

const actions = { onConfirm: () => {}, onViewAccount: async () => {} };

const yellow = {
	binId: 'main',
	label: 'Yellow cart',
	message: 'Place the book on the yellow cart.',
	image: '/branding/return-carts/buchwagen-gelb.png'
};
const red = {
	binId: 'reserved',
	label: 'Red cart',
	color: 'red',
	message: 'Place the book on the red cart.',
	image: '/branding/return-carts/buchwagen-rot.png'
};

function item(status: SessionItem['status'], id: string): SessionItem {
	return {
		rfidData: { id, timestamp: new Date(0) },
		mediaItem: { barcode: id, title: `Book ${id}`, shelfmark: `Shelf ${id}` },
		timestamp: 0,
		status,
		message: status === 'success' ? 'Returned' : 'Could not return'
	};
}

function classesForText(html: string, text: string) {
	const elements = html.matchAll(/<\w+\b[^>]*\bclass="([^"]*)"[^>]*>([^<>]+)<\//g);
	const element = Array.from(elements).find(([, , content]) => content.trim() === text);
	return element?.[1].split(/\s+/);
}

it.each(['borrow', 'return'] as const)(
	'offers a separate account action after %s',
	async (type) => {
		const { body } = await render(CheckoutSummaryModal, {
			props: {
				idleTimeoutSeconds: 60,
				...actions,
				session: { type, startedAt: 0, items: [item('success', '1')] }
			}
		});

		expect(body).toMatch(/<button[^>]*>\s*Done and view account\s*<\/button>/);
		expect(body).toMatch(/<button[^>]*>\s*Finish &amp; Logout\s*<\/button>/);
	}
);

it('shows the configured summary timeout', async () => {
	const { body } = await render(CheckoutSummaryModal, {
		props: {
			idleTimeoutSeconds: 90,
			...actions,
			session: { type: 'borrow', startedAt: 0, items: [] }
		}
	});

	expect(body).toContain('90s');
	expect(body).not.toContain('Stay here');
});

it.each([
	{ locale: 'en', seconds: 20, label: 'Stay here' },
	{ locale: 'de', seconds: 8, label: 'Hier bleiben' }
])('offers a $label button immediately with a $seconds-second timeout', async (testCase) => {
	const { locale, seconds, label } = testCase;
	const request = new Request('http://localhost/checkout/return', {
		headers: { cookie: `PARAGLIDE_LOCALE=${locale}` }
	});
	const response = await paraglideMiddleware(request, async () => {
		const { body } = await render(CheckoutSummaryModal, {
			props: {
				idleTimeoutSeconds: seconds,
				...actions,
				session: { type: 'return', startedAt: 0, items: [] }
			}
		});
		return new Response(body);
	});
	const html = await response.text();
	const button = html.match(new RegExp(`<button([^>]*)>\\s*${label}\\s*</button>`));
	expect(button?.[1]).toContain('type="button"');
	expect(button?.[1]).not.toMatch(/disabled|tabindex="-1"/);
	expect(html).toContain(`${seconds}s`);
});

it('shows the red cart only for the successful return, even with an RFID warning', async () => {
	const { body } = await render(CheckoutSummaryModal, {
		props: {
			idleTimeoutSeconds: 60,
			...actions,
			session: {
				type: 'return',
				startedAt: 0,
				items: [
					{ ...item('success', '1'), directive: red, rfidWarning: 'RFID update pending' },
					{ ...item('failed', '2'), directive: yellow }
				]
			}
		}
	});

	expect(body).toContain(red.label);
	expect(classesForText(body, red.message)).toEqual(
		expect.arrayContaining(['text-sm', 'text-base-content/90'])
	);
	expect(classesForText(body, 'Shelf 1')).toEqual(
		expect.arrayContaining(['text-sm', 'text-base-content/90'])
	);
	expect(classesForText(body, 'Shelf 2')).toEqual(
		expect.arrayContaining(['text-sm', 'text-base-content/70'])
	);
	expect(body).toContain(`src="${red.image}"`);
	expect(body).not.toMatch(/\bbg-(success|error|warning)\b/);
	// Circulation remains successful, and the warning has its own icon beside its text.
	expect(body).toMatch(/Successfully\s+returned:\s*1/);
	expect(body.replace(/<!--.*?-->/gs, '')).toMatch(
		/<p[^>]*>\s*<svg[\s\S]*?<\/svg>\s*RFID update pending\s*<\/p>/
	);
	expect(body).toContain('Could not return');
	expect(body).not.toContain(yellow.label);
	expect(body).not.toContain(yellow.message);
	expect(body).not.toContain(yellow.image);
});

it('shows an accepted scan-in with no loan separately from newly returned books', async () => {
	const message = 'This item was not on loan. No new return was recorded.';
	const { body } = await render(CheckoutSummaryModal, {
		props: {
			idleTimeoutSeconds: 60,
			...actions,
			session: {
				type: 'return',
				startedAt: 0,
				items: [
					item('success', '1'),
					{
						...item('success', '2'),
						message,
						returnWithoutLoan: true,
						directive: yellow,
						rfidWarning: 'RFID update pending'
					}
				]
			}
		}
	});

	expect(body).toMatch(/Successfully\s+returned:\s*1/);
	expect(body).toContain('Scanned items that were not on loan');
	expect(body).toContain(message);
	expect(body).toContain(yellow.message);
	expect(body).toContain('RFID update pending');
	expect(body).not.toContain('could not be processed');
});

it('does not invent a cart or shelfmark for a successful return', async () => {
	const { body } = await render(CheckoutSummaryModal, {
		props: {
			idleTimeoutSeconds: 60,
			...actions,
			session: {
				type: 'return',
				startedAt: 0,
				items: [
					{
						...item('success', '1'),
						directive: null,
						mediaItem: { barcode: '1', title: 'Book 1', returnDirective: yellow }
					}
				]
			}
		}
	});

	expect(body).toContain('Book 1');
	expect(body).toMatch(/>\s*—\s*<\/div>/);
	expect(body).not.toContain(yellow.label);
	expect(body).not.toContain('<img');
});

it('shows both recorded returns when different media IDs shared an EPC', async () => {
	const items = [item('success', 'first'), item('success', 'second')].map((entry) => ({
		...entry,
		rfidData: { ...entry.rfidData, id: 'same-epc', mediaId: entry.mediaItem?.barcode }
	}));
	const { body } = await render(CheckoutSummaryModal, {
		props: {
			idleTimeoutSeconds: 60,
			...actions,
			session: { type: 'return', startedAt: 0, items }
		}
	});

	expect(body).toContain('Book first');
	expect(body).toContain('Book second');
});

it('shows only the latest saved outcome when legacy entries have the same Checkout item identifier', async () => {
	const latest = { ...item('success', 'epc'), timestamp: 2 };
	const older = { ...item('failed', 'epc'), mediaItem: { barcode: 'epc', title: 'Older result' } };
	older.rfidData.mediaId = '';
	const { body } = await render(CheckoutSummaryModal, {
		props: {
			idleTimeoutSeconds: 60,
			...actions,
			session: { type: 'return', startedAt: 0, items: [latest, older] }
		}
	});

	expect(body).toContain('Book epc');
	expect(body).not.toContain('Older result');
	expect(body).not.toContain('Could not return');
});

it('keeps the original shelfmark style and omits the return cart for Borrow', async () => {
	const { body } = await render(CheckoutSummaryModal, {
		props: {
			idleTimeoutSeconds: 60,
			...actions,
			session: {
				type: 'borrow',
				startedAt: 0,
				items: [{ ...item('success', '1'), directive: yellow }]
			}
		}
	});

	expect(classesForText(body, 'Shelf 1')).toEqual(
		expect.arrayContaining(['text-sm', 'text-base-content/70'])
	);
	expect(body).not.toContain(yellow.label);
	expect(body).not.toContain(yellow.message);
});
