import { dev } from '$app/env';
import type { Cookies } from '@sveltejs/kit';

export const AUTH_COOKIE_NAME = 'bw_auth_user';
export const ADMIN_LMS_COOKIE_NAME = 'bw_admin_lms_user';
type LmsSessionCookie = typeof AUTH_COOKIE_NAME | typeof ADMIN_LMS_COOKIE_NAME;

const AUTH_COOKIE_MAX_AGE = 60 * 5; // 5 minutes

function cookieOptions(url?: URL) {
	const secure = url ? url.protocol === 'https:' : !dev;
	return {
		path: '/',
		httpOnly: true,
		sameSite: 'lax' as const,
		secure,
		maxAge: AUTH_COOKIE_MAX_AGE
	};
}

export function setAuthCookie(
	cookies: Cookies,
	user: string,
	url?: URL,
	name: LmsSessionCookie = AUTH_COOKIE_NAME
) {
	cookies.set(name, user, cookieOptions(url));
}

export function clearAuthCookie(
	cookies: Cookies,
	url?: URL,
	name: LmsSessionCookie = AUTH_COOKIE_NAME
) {
	const { path, sameSite, secure } = cookieOptions(url);
	cookies.delete(name, { path, sameSite, secure });
}

export function getAuthUserFromCookies(
	cookies: Cookies,
	name: LmsSessionCookie = AUTH_COOKIE_NAME
): string | null {
	return cookies.get(name) ?? null;
}
