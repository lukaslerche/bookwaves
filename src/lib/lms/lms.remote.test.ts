import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error SvelteKit's internal request-context helper has no public types.
import { with_request_store } from '@sveltejs/kit/internal/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// Exercise remote handlers without running the HTTP transport or a live Alma instance.
const cookies = new Map<string, string>();
function withTestRequestContext<T>(run: () => T): T {
	const url = new URL('https://checkout.test');
	return with_request_store(
		{
			event: {
				url,
				request: new Request(url, { method: 'POST' }),
				cookies: {
					get: (name: string) => cookies.get(name),
					set: (name: string, value: string) => cookies.set(name, value),
					delete: (name: string) => cookies.delete(name)
				}
			},
			state: { remote: { data: null } }
		},
		run
	);
}

let directory: string;
let configPath: string;

beforeEach(() => {
	vi.resetModules();
	cookies.clear();
	directory = mkdtempSync(join(tmpdir(), 'bookwaves-checkout-login-'));
	configPath = join(directory, 'config.yaml');
	vi.stubEnv('CONFIG_FILE_PATH', configPath);
	vi.stubEnv('NODE_ENV', 'production');
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	rmSync(directory, { recursive: true, force: true });
});

function configureCheckout(blockOption = '  block_blocked_users: true\n') {
	writeFileSync(
		configPath,
		'log_level: silent\nlms:\n  type: alma\n  api_key: test-only\nlogin:\n  mode: username_password_or_pin\n' +
			'checkout:\n  auto_borrow: false\n' +
			blockOption +
			'middleware_instances: []\n'
	);
}

const patron = { user: 'patron-id', loginSecret: '1234' };

function stubAlmaBlockLookup(blockLookup: () => Response) {
	vi.stubGlobal('fetch', async (input: string) => {
		const url = new URL(input);
		if (url.searchParams.get('view') === 'full') {
			return url.searchParams.get('user_id_type') === 'all_unique'
				? blockLookup()
				: new Response(null, { status: 404 });
		}
		return Response.json({ full_name: 'Patron', pin_number: '1234' });
	});
}

it('does not start a Checkout session for a verified patron with an active Alma block', async () => {
	configureCheckout();
	stubAlmaBlockLookup(() =>
		Response.json({ full_name: 'Patron', user_block: [{ block_status: 'ACTIVE' }] })
	);
	const { loginUser } = await import('./lms.remote.js');

	await expect(withTestRequestContext(() => loginUser(patron))).resolves.toBe('blocked');
	expect(cookies.has('bw_auth_user')).toBe(false);
});

it.each([
	['active', [{ block_status: 'Active' }], 'blocked'],
	['active alongside a malformed entry', [{ block_status: 'ACTIVE' }, {}], 'blocked'],
	['inactive', [{ block_status: 'INACTIVE' }], 'success'],
	['omitted blocks', undefined, 'success'],
	['invalid status', [{ block_status: 'UNKNOWN' }], 'unavailable']
] as const)('handles full Alma user data with %s', async (_label, user_block, expected) => {
	configureCheckout();
	stubAlmaBlockLookup(() =>
		Response.json({ full_name: user_block === undefined ? 'Patron' : undefined, user_block })
	);
	const { loginUser } = await import('./lms.remote.js');

	await expect(withTestRequestContext(() => loginUser(patron))).resolves.toBe(expected);
	expect(cookies.get('bw_auth_user')).toBe(expected === 'success' ? patron.user : undefined);
});

it('clears a refused Checkout login without leaving a stale user in the LMS client', async () => {
	configureCheckout();
	vi.stubGlobal('fetch', async (input: string) => {
		const url = new URL(input);
		if (url.searchParams.get('op') === 'auth') return new Response(null, { status: 401 });
		return Response.json({
			full_name: 'Patron',
			pin_number: '5678',
			user_block: [{ block_status: 'ACTIVE' }]
		});
	});
	const { loginUser, resumeCurrentUserSession, getAccount } = await import('./lms.remote.js');
	cookies.set('bw_auth_user', 'previous-patron');
	await expect(withTestRequestContext(() => resumeCurrentUserSession())).resolves.toBe(true);

	await expect(withTestRequestContext(() => loginUser(patron))).resolves.toBe('invalid');
	expect(cookies.has('bw_auth_user')).toBe(false);
	await expect(withTestRequestContext(async () => await getAccount())).rejects.toThrow('No user');
});

it.each([503, 200])(
	'returns a retryable result for an unreadable block lookup (HTTP %s)',
	async (status) => {
		configureCheckout();
		stubAlmaBlockLookup(() => Response.json({}, { status }));
		const { loginUser } = await import('./lms.remote.js');

		await expect(withTestRequestContext(() => loginUser(patron))).resolves.toBe('unavailable');
		expect(cookies.has('bw_auth_user')).toBe(false);
	}
);

it.each(['', '  block_blocked_users: false\n'])(
	'leaves block checking off unless explicitly enabled (setting: %j)',
	async (setting) => {
		configureCheckout(setting);
		stubAlmaBlockLookup(() => new Response(null, { status: 503 }));
		const { loginUser } = await import('./lms.remote.js');

		await expect(withTestRequestContext(() => loginUser(patron))).resolves.toBe('success');
		expect(cookies.get('bw_auth_user')).toBe(patron.user);
	}
);

it.each([200, 503])(
	'preserves an existing Checkout session when a new one is denied (HTTP %s)',
	async (status) => {
		configureCheckout();
		cookies.set('bw_auth_user', 'previous-patron');
		stubAlmaBlockLookup(() =>
			Response.json({ user_block: [{ block_status: 'ACTIVE' }] }, { status })
		);
		const { loginUser } = await import('./lms.remote.js');

		await expect(withTestRequestContext(() => loginUser(patron))).resolves.toBe(
			status === 200 ? 'blocked' : 'unavailable'
		);
		expect(cookies.get('bw_auth_user')).toBe('previous-patron');
	}
);

it('resumes an active Checkout session even while Alma is unavailable', async () => {
	configureCheckout();
	stubAlmaBlockLookup(() => Response.json({ user_block: [] }));
	const { loginUser, resumeCurrentUserSession } = await import('./lms.remote.js');
	await expect(withTestRequestContext(() => loginUser(patron))).resolves.toBe('success');

	vi.stubGlobal('fetch', async () => new Response(null, { status: 503 }));
	await expect(withTestRequestContext(() => resumeCurrentUserSession())).resolves.toBe(true);
	expect(cookies.get('bw_auth_user')).toBe(patron.user);
});

it('keeps the Admin diagnostic identity separate from an active Checkout session', async () => {
	configureCheckout();
	vi.stubGlobal('fetch', async (input: string) => {
		const url = new URL(input);
		const diagnostic = url.pathname.endsWith('/diagnostic-id');
		const full_name = diagnostic ? 'Diagnostic patron' : 'Checkout patron';
		if (url.searchParams.get('view') === 'full') {
			return Response.json({
				full_name,
				user_block: diagnostic ? [{ block_status: 'ACTIVE' }] : []
			});
		}
		return Response.json({ full_name, pin_number: '1234' });
	});
	const { loginUser, adminLoginUser, adminGetAccount, adminLogoutUser, getAccount } =
		await import('./lms.remote.js');

	await expect(
		withTestRequestContext(() => adminLoginUser({ user: 'diagnostic-id', loginSecret: '1234' }))
	).resolves.toBe(true);
	expect(cookies.has('bw_auth_user')).toBe(false);
	await expect(withTestRequestContext(async () => await getAccount())).rejects.toThrow('No user');

	await expect(withTestRequestContext(() => loginUser(patron))).resolves.toBe('success');
	expect(cookies.get('bw_admin_lms_user')).toBe('diagnostic-id');

	await expect(withTestRequestContext(async () => await adminGetAccount())).resolves.toEqual({
		name: 'Diagnostic patron',
		fees: 0,
		loans: 0
	});
	await withTestRequestContext(() => adminLogoutUser());
	expect(cookies.has('bw_admin_lms_user')).toBe(false);
	expect(cookies.get('bw_auth_user')).toBe(patron.user);
	await expect(withTestRequestContext(async () => await adminGetAccount())).rejects.toThrow(
		'No user'
	);
	await expect(withTestRequestContext(async () => await getAccount())).resolves.toMatchObject({
		name: 'Checkout patron'
	});
});
