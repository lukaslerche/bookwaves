import { render } from 'svelte/server';
import { expect, it, vi } from 'vitest';
import { paraglideMiddleware } from '#lib/paraglide/server.js';
import { getConfig, parseConfigSource } from '#lib/server/config.js';
import { load } from './+page.server';
import Tagging from './+page.svelte';

vi.mock('#lib/server/config.js', async (importOriginal) => {
	const config = await importOriginal<typeof import('#lib/server/config.js')>();
	return {
		...config,
		getConfig: vi.fn(() =>
			config.parseConfigSource('lms: { type: mock }\nmiddleware_instances: []')
		)
	};
});

async function renderTagging(locale: string, setting?: boolean, twoFormats = true) {
	vi.mocked(getConfig).mockReturnValueOnce(
		parseConfigSource(`
lms: { type: mock }
middleware_instances: []
tagging:
${setting === undefined ? '' : `  label_format_as_location: ${setting}`}
  formats:
    - { name: DE386, description: Custom label A }
${twoFormats ? '    - { name: DE290, description: Custom label B }' : ''}
`)
	);
	const data = await load();
	const request = new Request('http://localhost/tagging', {
		headers: { cookie: `PARAGLIDE_LOCALE=${locale}` }
	});
	const response = await paraglideMiddleware(request, async () => {
		const { body } = await render(Tagging, { props: { data } });
		return new Response(body);
	});
	return response.text();
}

it.each([
	{ locale: 'en', setting: undefined, label: 'Format' },
	{ locale: 'de', setting: undefined, label: 'Format' },
	{ locale: 'en', setting: false, label: 'Format' },
	{ locale: 'de', setting: false, label: 'Format' },
	{ locale: 'en', setting: true, label: 'Location' },
	{ locale: 'de', setting: true, label: 'Standort' }
])(
	'shows $label in $locale with label_format_as_location=$setting',
	async ({ locale, setting, label }) => {
		const html = await renderTagging(locale, setting);
		const formatLabel = html.match(
			/<label[^>]*for="format-select"[^>]*>\s*<span[^>]*>([^<]*)<\/span>/
		);

		expect(formatLabel?.[1].trim()).toBe(label);
		expect(html).toContain('<option value="DE386">Custom label A</option>');
		expect(html).toContain('<option value="DE290">Custom label B</option>');
	}
);

it('keeps the format selector hidden when only one format is configured', async () => {
	const html = await renderTagging('de', true, false);

	expect(html).toMatch(/<div class="[^"]*\bhidden\b[^"]*">\s*<label[^>]*for="format-select"/);
	expect(html).toContain('id="barcode-input"');
});
