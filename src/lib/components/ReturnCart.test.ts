import { render } from 'svelte/server';
import { expect, it } from 'vitest';
import ReturnCart from './ReturnCart.svelte';

it.each([undefined, '/branding/return-carts/buchwagen-rot.png'])(
	'shows the configured live placement instruction with an optional image (%s)',
	async (image) => {
		const { body } = await render(ReturnCart, {
			props: {
				prominent: true,
				directive: {
					binId: 'reserved',
					color: 'red',
					label: 'Roter Buchwagen',
					message: 'Bitte legen Sie das Buch auf den roten Wagen.',
					image
				}
			}
		});

		expect(body).toContain('Roter Buchwagen');
		expect(body).not.toMatch(/\b(?:badge|btn)\b|<button\b/);
		expect(body).toContain('Bitte legen Sie das Buch auf den roten Wagen.');
		if (image) expect(body).toContain(`src="${image}"`);
		else expect(body).not.toContain('<img');
	}
);
