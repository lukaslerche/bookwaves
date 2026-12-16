import { render } from 'svelte/server';
import { expect, it, vi } from 'vitest';
import LoginModal from './LoginModal.svelte';

vi.mock('#lib/lms/lms.remote.js', () => ({ loginUser: vi.fn() }));
vi.mock('#lib/auth/validate.remote.js', () => ({ validateLoginScanRemote: vi.fn() }));

it('offers a camera in scanner-only login without a user-number field', async () => {
	const { body } = await render(LoginModal, {
		props: { loginMode: 'scanner_only', onSuccess: () => {} }
	});

	expect(body).toContain('id="login-qr-reader-');
	expect(body).not.toContain('autocomplete="username"');
	expect(body).not.toContain('type="submit"');
});

it('offers a user-number field and a camera toggle when manual login is supported', async () => {
	const { body } = await render(LoginModal, {
		props: { loginMode: 'username_or_scanner', onSuccess: () => {} }
	});

	expect(body).toContain('autocomplete="username"');
	expect(body).toContain('type="submit"');
	expect(body).toContain('Scan with camera');
});
