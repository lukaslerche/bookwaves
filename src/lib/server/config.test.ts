import fs from 'fs';
import { describe, expect, it } from 'vitest';
import { parseConfigSource } from './config';

const MINIMAL = `
lms:
  type: mock
middleware_instances:
  - id: mock1
    type: mock
`;

const cart = (binId: string, when: string) => `
  - binId: ${binId}
    color: yellow
    label: { de: 'Wagen', en: 'Cart' }
    message: { de: 'Bitte hier ablegen.', en: 'Please place it here.' }
    when: ${when}
`;

const CATCH_ALL = cart('main', '{ always: true }');
const REQUESTED = cart('reserved', '{ any: [{ field: has_request, equals: true }] }');

const profile = (id: string, extra = '') => `
    - id: ${id}
      library: MAIN
      circulation_desk: DESK
${extra}`;

describe('parseConfigSource', () => {
	it('accepts the shipped example configuration', () => {
		const config = parseConfigSource(
			fs.readFileSync(new URL('../../../config.example.yaml', import.meta.url), 'utf8')
		);

		expect(config.middlewareConfigProblems).toEqual([]);
		expect(config.checkout?.profiles?.length).toBeGreaterThan(0);
	});

	it.each([
		['omitted', '', 'off'],
		['off', 'checkout: { security_sync: off }', 'off'],
		['observe', 'checkout: { security_sync: observe }', 'observe'],
		['sync', 'checkout: { security_sync: sync }', 'sync'],
		['invalid', 'checkout: { security_sync: true }', 'off']
	])('parses Book Info security mode: %s', (_label, checkout, expected) => {
		expect(parseConfigSource(`${MINIMAL}${checkout}`).checkout?.security_sync).toBe(expected);
	});

	it.each(['"false"', 'null'])('rejects non-boolean block_blocked_users: %s', (value) => {
		expect(() =>
			parseConfigSource(`${MINIMAL}checkout: { block_blocked_users: ${value} }`)
		).toThrow('checkout.block_blocked_users must be a boolean');
	});

	it('requires lms.type', () => {
		expect(() => parseConfigSource('middleware_instances: []')).toThrow('lms.type is required');
	});

	it.each(['null', '42', '[]', '{}', '{ id: bad }', '{ id: bad, type: 42 }'])(
		'rejects malformed middleware entry %s with its configuration path',
		(entry) => {
			expect(() => parseConfigSource(`${MINIMAL}  - ${entry}\n`)).toThrow(
				'middleware_instances[1] must be an object with non-empty string id and type'
			);
		}
	);

	it('reports an unrecognised middleware type without refusing to load', () => {
		const config = parseConfigSource(`
lms:
  type: mock
middleware_instances:
  - id: good
    type: mock
  - id: typo
    type: fieg
`);

		expect(config.middlewareConfigProblems).toEqual([
			{
				id: 'typo',
				type: 'fieg',
				message:
					'Middleware "typo" has unrecognised type "fieg". Recognised types: mock, feig, http.'
			}
		]);
	});

	it.each(['feig', 'http', 'HTTP', 'mock'])('recognises middleware type %s', (type) => {
		const config = parseConfigSource(`
lms:
  type: mock
middleware_instances:
  - id: m
    type: ${type}
`);

		expect(config.middlewareConfigProblems).toEqual([]);
	});

	it.each([
		{ label: 'omitted', gate: '', enabled: false },
		{ label: 'false', gate: 'gate: { compact: false }', enabled: false },
		{ label: 'true', gate: 'gate: { compact: true }', enabled: true },
		{ label: 'a quoted true', gate: 'gate: { compact: "true" }', enabled: false }
	])('sets compact Gate to $enabled when the setting is $label', ({ gate, enabled }) => {
		expect(parseConfigSource(`${MINIMAL}${gate}`).gate?.compact).toBe(enabled);
	});

	it('does not suppress the identifier keyboard by default', () => {
		expect(parseConfigSource(MINIMAL).login?.suppress_identifier_keyboard).toBe(false);
	});

	it.each([
		['true', true],
		['false', false],
		['"true"', false]
	])('normalizes suppress_identifier_keyboard: %s to %s', (value, enabled) => {
		const config = parseConfigSource(`${MINIMAL}
login:
  mode: username_password_or_pin
  suppress_identifier_keyboard: ${value}
`);
		expect(config.login?.suppress_identifier_keyboard).toBe(enabled);
	});

	it('enables a separate login timeout only when configured', () => {
		expect(parseConfigSource(MINIMAL).login?.idle_timeout_seconds).toBeUndefined();
		const config = parseConfigSource(`${MINIMAL}
login:
  idle_timeout_seconds: 12
`);
		expect(config.login?.idle_timeout_seconds).toBe(12);
		expect(config.checkout?.idle_timeout_seconds).toBe(60);
	});

	it.each(['0', '-1', '1.5', '"60"', 'null'])('rejects invalid login timeout %s', (value) => {
		expect(() =>
			parseConfigSource(`${MINIMAL}
login:
  idle_timeout_seconds: ${value}
`)
		).toThrow('login.idle_timeout_seconds must be a positive integer');
	});

	it('shows shelfmarks by default when hide_shelfmark_on is omitted', () => {
		expect(parseConfigSource(MINIMAL).hide_shelfmark_on).toEqual([]);
	});

	it.each([
		['[]', []],
		['[borrow]', ['borrow']],
		['[return]', ['return']],
		['[list]', ['list']],
		['[gate]', ['gate']],
		['[return, gate]', ['return', 'gate']],
		['[borrow, return, list, gate]', ['borrow', 'return', 'list', 'gate']],
		['gate', []],
		['[list, "Gate", account, 42, null]', ['list']]
	])('hides shelfmarks only on supported screens listed in %s', (value, expected) => {
		expect(parseConfigSource(`${MINIMAL}hide_shelfmark_on: ${value}`).hide_shelfmark_on).toEqual(
			expected
		);
	});

	it.each([
		['omitted', '', true],
		['enabled', 'checkout: { auto_borrow: true }', true],
		['disabled', 'checkout: { auto_borrow: false }', false],
		['quoted', 'checkout: { auto_borrow: "false" }', true]
	])('normalizes automatic Borrow when %s', (_label, checkout, expected) => {
		expect(parseConfigSource(`${MINIMAL}${checkout}`).checkout?.auto_borrow).toBe(expected);
	});

	it.each([
		['omitted', '', true, true],
		['enabled', 'checkout: { auto_return: true }', true, true],
		['disabled', 'checkout: { auto_return: false }', false, true],
		['quoted', 'checkout: { auto_return: "false" }', true, true],
		['manual Borrow only', 'checkout: { auto_borrow: false }', true, false],
		['both manual', 'checkout: { auto_borrow: false, auto_return: false }', false, false]
	])(
		'normalizes automatic Return independently when %s',
		(_label, checkout, autoReturn, autoBorrow) => {
			expect(parseConfigSource(`${MINIMAL}${checkout}`).checkout).toMatchObject({
				auto_return: autoReturn,
				auto_borrow: autoBorrow
			});
		}
	);

	it('defaults the checkout idle timeout to 60 seconds', () => {
		expect(parseConfigSource(MINIMAL).checkout?.idle_timeout_seconds).toBe(60);
	});

	it('uses the configured checkout idle timeout in seconds', () => {
		const config = parseConfigSource(`${MINIMAL}
checkout:
  idle_timeout_seconds: 90
`);
		expect(config.checkout?.idle_timeout_seconds).toBe(90);
	});

	it.each(['0', '-1', '0.5', '"90"', 'null', '.inf'])(
		'rejects invalid checkout idle timeout %s',
		(value) => {
			expect(() =>
				parseConfigSource(`${MINIMAL}
checkout:
  idle_timeout_seconds: ${value}
`)
			).toThrow('checkout.idle_timeout_seconds must be a positive integer');
		}
	);

	it('rejects a duplicated checkout profile id', () => {
		const source = `${MINIMAL}
checkout:
  profiles:${profile('desk')}${profile('desk')}`;

		expect(() => parseConfigSource(source)).toThrow('duplicate checkout.profiles id "desk"');
	});

	describe('return directives', () => {
		it('are off when global_return_directives is absent', () => {
			const config = parseConfigSource(`${MINIMAL}
checkout:
  profiles:${profile('desk')}`);

			expect(config.checkout?.profiles?.[0].return_directives).toEqual([]);
		});

		it('require a catch-all so no returned item goes without a cart', () => {
			const source = `${MINIMAL}
global_return_directives:${REQUESTED}
checkout:
  profiles:${profile('desk')}`;

			expect(() => parseConfigSource(source)).toThrow('catch-all directive');
		});

		it('reject a duplicated binId', () => {
			const source = `${MINIMAL}
global_return_directives:${CATCH_ALL}${CATCH_ALL}
checkout:
  profiles:${profile('desk')}`;

			expect(() => parseConfigSource(source)).toThrow('duplicate global_return_directives binId');
		});

		it('are inherited by a profile that names none', () => {
			const config = parseConfigSource(`${MINIMAL}
global_return_directives:${REQUESTED}${CATCH_ALL}
checkout:
  profiles:${profile('desk')}`);

			expect(config.checkout?.profiles?.[0].return_directives.map((d) => d.binId)).toEqual([
				'reserved',
				'main'
			]);
		});

		it('can be opted out of by one profile with an empty list', () => {
			const config = parseConfigSource(`${MINIMAL}
global_return_directives:${CATCH_ALL}
checkout:
  profiles:${profile('desk', '      return_directives: []')}`);

			expect(config.checkout?.profiles?.[0].return_directives).toEqual([]);
		});

		it('let a profile override only the keys it sets', () => {
			const config = parseConfigSource(`${MINIMAL}
global_return_directives:${CATCH_ALL}
checkout:
  profiles:${profile('desk', '      return_directives:\n        - binId: main\n          color: red')}`);

			const [directive] = config.checkout?.profiles?.[0].return_directives ?? [];
			expect(directive.color).toBe('red');
			expect(directive.label).toEqual({ de: 'Wagen', en: 'Cart' });
		});

		it.each([
			[undefined, '/branding/main.png'],
			['/branding/desk.png', '/branding/desk.png'],
			[null, undefined],
			['https://example.com/cart.png', 'https://example.com/cart.png'],
			['http://example.com/cart.png', 'http://example.com/cart.png'],
			['file:///branding/cart.png', undefined],
			['//example.com/cart.png', undefined],
			['/\\example.com/cart.png', undefined],
			['cart.png', undefined]
		])('resolves a return cart photo with profile image %s', (image, expected) => {
			const override = image === undefined ? '' : `\n          image: ${JSON.stringify(image)}`;
			const config = parseConfigSource(`${MINIMAL}
global_return_directives:${CATCH_ALL}    image: '/branding/main.png'
checkout:
  profiles:${profile('desk', `      return_directives:\n        - binId: main${override}`)}`);

			const directive = config.checkout?.profiles?.[0].return_directives[0];
			expect(directive?.binId).toBe('main');
			expect(directive?.image).toBe(expected);
		});

		it('reject a profile entry naming a bin the global list does not define', () => {
			const source = `${MINIMAL}
global_return_directives:${CATCH_ALL}
checkout:
  profiles:${profile('desk', '      return_directives:\n        - binId: nowhere')}`;

			expect(() => parseConfigSource(source)).toThrow('"nowhere" has no matching entry');
		});

		it('reject a profile list that drops the catch-all', () => {
			const source = `${MINIMAL}
global_return_directives:${REQUESTED}${CATCH_ALL}
checkout:
  profiles:${profile('desk', '      return_directives:\n        - binId: reserved')}`;

			expect(() => parseConfigSource(source)).toThrow('catch-all directive');
		});
	});
});
