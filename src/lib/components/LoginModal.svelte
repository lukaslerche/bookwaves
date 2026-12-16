<script lang="ts">
	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import IdleCountdownWarning from './IdleCountdownWarning.svelte';
	import { createLoginInactivity } from '#lib/client/login-inactivity.js';
	import { loginUser } from '#lib/lms/lms.remote.js';
	import { validateLoginScanRemote } from '#lib/auth/validate.remote.js';
	import { setAuthUser } from '#lib/stores/auth.js';
	import { CircleX } from '@lucide/svelte';
	import { clientLogger } from '#lib/client/logger.js';
	import { m } from '#lib/paraglide/messages.js';
	import { getLocale } from '#lib/paraglide/runtime.js';
	import type { Attachment } from 'svelte/attachments';
	import type { LoginHelpImageConfig } from '#lib/types/login.js';

	type LoginMode =
		| 'username_password'
		| 'username_only'
		| 'scanner_only'
		| 'username_or_scanner'
		| 'username_password_or_pin';

	interface Props {
		onSuccess: () => void;
		onCancel?: () => void;
		loginMode?: LoginMode;
		loginHelpImage?: LoginHelpImageConfig;
		scannerFocusAssist?: boolean;
		topAlignedModal?: boolean;
		suppressIdentifierKeyboard?: boolean;
		idleTimeoutSeconds?: number;
        blockInactiveUsers?: boolean;
	}

	let {
		onSuccess,
		onCancel,
		loginMode = 'username_password',
		loginHelpImage,
		scannerFocusAssist = false,
		topAlignedModal = false,
		suppressIdentifierKeyboard = false,
        blockInactiveUsers = false,
		idleTimeoutSeconds
	}: Props = $props();
	let countdownSeconds = $state<number | undefined>(undefined);
	const loginInactivity = createLoginInactivity({
		seconds: untrack(() => idleTimeoutSeconds),
		onTick: (seconds) => (countdownSeconds = seconds),
		onExpired: handleCancel
	});
	let closed = false;

	const helpImage = $derived.by(() => {
		if (!loginHelpImage) return undefined;
		if (typeof loginHelpImage === 'string') {
			return loginHelpImage;
		}
		return loginHelpImage[getLocale()];
	});

	const requiresLoginSecret = $derived(
		loginMode === 'username_password' || loginMode === 'username_password_or_pin'
	);
	const loginSecretLabel = $derived(
		loginMode === 'username_password_or_pin' ? m.pin_or_password() : m.password()
	);
	const missingLoginSecretMessage = $derived(
		loginMode === 'username_password_or_pin'
			? m.please_enter_a_password_or_pin()
			: m.please_enter_a_password()
	);
	const hasCameraToggle = $derived(loginMode === 'username_or_scanner');
	const scannerOnlyMode = $derived(loginMode === 'scanner_only');
	const supportsScanner = $derived(hasCameraToggle || scannerOnlyMode);
	let username = $state('');
	let loginSecret = $state('');
	let isLoading = $state(false);
	let errorMessage = $state('');
	let scannerOpen = $state(false);
	let scannerStatus = $state<'idle' | 'starting' | 'scanning' | 'error'>('idle');
	let scannerError = $state('');
	let isHandlingScan = $state(false);
	let lastScannedCode = $state('');
	let lastScannedAt = $state(0);
	let scannerInstance: import('html5-qrcode').Html5Qrcode | null = null;
	let scannerStartup: Promise<void> | undefined;
	let scannerShutdown: Promise<void> | undefined;
	const SCAN_DUPLICATE_COOLDOWN_MS = 2500;
	const LOGIN_SECRET_SCAN_MAX_CHAR_INTERVAL_MS = 30;
	const LOGIN_SECRET_SCAN_MIN_LENGTH = 4;
	const FOCUS_RECOVERY_DELAY_MS = 100;
	const usernameInputId = 'username';
	const loginSecretInputId = 'login-secret';
	const scannerId = $props.id();
	const scannerElementId = `login-qr-reader-${scannerId}`;
	let usernameInput: HTMLInputElement | undefined;
	let loginSecretInput: HTMLInputElement | undefined;
	let lastLoginSecretCharacterAt = 0;
	let loginSecretScanCandidate = '';
	const captureUsernameInput: Attachment<HTMLInputElement> = (element) => {
		usernameInput = element;
		return () => {
			if (usernameInput === element) usernameInput = undefined;
		};
	};
	const captureLoginSecretInput: Attachment<HTMLInputElement> = (element) => {
		loginSecretInput = element;
		return () => {
			if (loginSecretInput === element) loginSecretInput = undefined;
		};
	};

	function focusUsernameInput() {
		usernameInput?.focus();
		usernameInput?.select();
	}

	function isInteractiveElement(element: Element): boolean {
		return Boolean(
			element.closest('input, button, textarea, select, label, a, [role="button"], [tabindex]')
		);
	}

	function handleDocumentFocusRecovery(event: Event) {
		if (!scannerFocusAssist) return;
		if (event.target instanceof Element && isInteractiveElement(event.target)) return;

		setTimeout(() => {
			focusUsernameInput();
		}, FOCUS_RECOVERY_DELAY_MS);
	}

	function handleLoginSecretCharacter(key: string) {
		const now = Date.now();
		const charInterval = now - lastLoginSecretCharacterAt;

		loginSecretScanCandidate =
			charInterval >= 0 && charInterval < LOGIN_SECRET_SCAN_MAX_CHAR_INTERVAL_MS
				? loginSecretScanCandidate + key
				: key;
		lastLoginSecretCharacterAt = now;
	}
	function closeLogin() {
		if (closed) return;
		closed = true;
		loginInactivity.close();
		if (scannerStartup || scannerInstance) void stopScanner();
	}

	function handleCancel() {
		if (closed || isLoading) return;
		closeLogin();
		onCancel?.();
	}

	function handleLoginSecretKeydown(e: KeyboardEvent) {
		if (!scannerFocusAssist) return;

		if (e.key === 'Tab' || e.key === 'Enter') {
			const scannedIdentifier = loginSecretScanCandidate.trim();
			if (scannedIdentifier.length >= LOGIN_SECRET_SCAN_MIN_LENGTH) {
				e.preventDefault();
				username = scannedIdentifier;
				loginSecret = '';
				errorMessage = '';
				focusUsernameInput();
			}
			loginSecretScanCandidate = '';
		} else if (e.key.length === 1) {
			handleLoginSecretCharacter(e.key);
		} else {
			loginSecretScanCandidate = '';
		}
	}

	onMount(() => {
		loginInactivity.recordActivity();
		if (!scannerOnlyMode || scannerFocusAssist) {
			focusUsernameInput();
		}

		if (scannerOnlyMode) startScanner();
	});

	onDestroy(closeLogin);

	function handleScannerButton() {
		loginInactivity.recordActivity();
		if (scannerOpen && !scannerOnlyMode) void stopScanner();
		else startScanner();
	}

	function startScanner() {
		if (closed || scannerStartup || scannerShutdown || scannerStatus === 'scanning') return;
		scannerStartup = openScanner().finally(() => {
			scannerStartup = undefined;
		});
	}

	async function openScanner() {
		scannerError = '';
		scannerStatus = 'starting';
		scannerOpen = true;

		try {
			await tick();
			if (closed) return;
			const { Html5Qrcode } = await import('html5-qrcode');
			if (closed) return;
			scannerInstance = scannerInstance ?? new Html5Qrcode(scannerElementId);

			await scannerInstance.start(
				{ facingMode: 'environment' },
				{ fps: 10, qrbox: { width: 220, height: 220 } },
				handleScanSuccess,
				() => {}
			);

			scannerStatus = 'scanning';
		} catch (error) {
			if (closed) return;
			scannerStatus = 'error';
			scannerOpen = scannerOnlyMode;
			scannerError = 'Unable to start the camera scanner.';
			clientLogger.error('Scanner start error:', error);
		}
	}

	function stopScanner() {
		scannerShutdown ??= closeScanner().finally(() => {
			scannerShutdown = undefined;
		});
		return scannerShutdown;
	}

	async function closeScanner() {
		try {
			// The scanner cannot stop until a pending camera start has settled.
			await scannerStartup;
			if (scannerStatus === 'scanning') await scannerInstance?.stop();
			scannerInstance?.clear();
		} catch (error) {
			clientLogger.error('Scanner stop error:', error);
		} finally {
			scannerOpen = false;
			scannerStatus = 'idle';
		}
	}

	async function handleScanSuccess(decodedText: string) {
		const normalized = decodedText.trim();
		if (!normalized) return;
		if (closed || isLoading || isHandlingScan || scannerShutdown) return;

		const now = Date.now();
		if (normalized === lastScannedCode && now - lastScannedAt < SCAN_DUPLICATE_COOLDOWN_MS) {
			return;
		}

		isHandlingScan = true;
		lastScannedCode = normalized;
		lastScannedAt = now;

		try {
			await loginInactivity.duringAuthentication(async () => {
				const validatedUsername = await validateLoginScanRemote(normalized);
				if (closed) return;
				if (!validatedUsername) {
					errorMessage = 'Scanned code could not be validated.';
					if (scannerOnlyMode) startScanner();
					return;
				}

				username = validatedUsername;
				await stopScanner();

				if (requiresLoginSecret) {
					await tick();
					loginSecretInput?.focus();
					return;
				}

				await handleSubmit();
			});
		} catch {
			if (!closed) errorMessage = 'Scanned code could not be validated.';
		} finally {
			isHandlingScan = false;
		}
	}

	function recoverFromFailedLogin(username: string) {
		lastScannedCode = username;
		lastScannedAt = Date.now();
		if (scannerOnlyMode) startScanner();
	}

	async function handleSubmit(event?: Event) {
		event?.preventDefault();
		if (closed || isLoading) return;
		loginInactivity.recordActivity();

		const normalizedUsername = username.trim();
		const shouldAutoRestartScanner = scannerOnlyMode;

		if (!normalizedUsername) {
			errorMessage = m.please_enter_a_username();
			if (shouldAutoRestartScanner) startScanner();
			return;
		}

		if (requiresLoginSecret && !loginSecret) {
			errorMessage = missingLoginSecretMessage;
			if (shouldAutoRestartScanner) startScanner();
			return;
		}

		isLoading = true;
		errorMessage = '';

		try {
			await loginInactivity.duringAuthentication(async () => {
				if (scannerOpen) await stopScanner();
				if (closed) return;
				const payload = requiresLoginSecret
					? { user: normalizedUsername, loginSecret }
					: { user: normalizedUsername };
				const result = await loginUser(payload);
                console.debug(`check result is "${result}"`);
				if (closed) return;

				if (result === 'success') {
					closeLogin();
					setAuthUser(normalizedUsername);
					onSuccess();
					return;
				}

				switch (true) {
					case result === 'blocked':
						errorMessage = m.user_blocked();
						break;
                    case result === 'inactive':
						errorMessage = m.user_inactive();
						break;
					case result === 'unavailable':
						errorMessage = m.an_error_occurred_please_try_again();
						break;
					case result === 'invalid':
						errorMessage = m.login_failed_please_try_again();
						break;
                    case /^limitExceeded;(\d+(?:\.\d+)?)$/.test(result):
                        const amount = Number(result.split(';')[1]);
                        errorMessage = m.fee_threshold_exceeded({ totalSum: amount });
                        break;
				}
				recoverFromFailedLogin(normalizedUsername);
			});
		} catch (error) {
			if (closed) return;
			errorMessage = m.an_error_occurred_please_try_again();
			clientLogger.error('Login error:', error);
			recoverFromFailedLogin(normalizedUsername);
		} finally {
			isLoading = false;
		}
	}
</script>

<svelte:document onclick={handleDocumentFocusRecovery} ontouchend={handleDocumentFocusRecovery} />

<div
	class="modal-open modal"
	style:place-items={topAlignedModal ? 'start center' : undefined}
	style:padding-top={topAlignedModal ? '3rem' : undefined}
>
	<div
		class="modal-box max-w-4xl rounded-3xl bg-base-100/95 text-base-content shadow-2xl ring-1 ring-base-300/70"
	>
		<div class="flex flex-col gap-6 md:flex-row md:items-stretch">
			{#if helpImage}
				<div class="md:w-72 md:shrink-0">
					<img
						src={helpImage}
						alt={m.login_required()}
						class="h-full w-full rounded-2xl object-cover shadow-xl"
					/>
				</div>
			{/if}

			<div class="min-w-0 flex-1">
				<div class="flex items-start justify-between gap-3">
					<div>
						<h3 class="text-3xl leading-tight font-black">{m.login_required()}</h3>
					</div>
				</div>

				{#if errorMessage}
					<div class="mt-4 rounded-2xl border border-error/30 bg-error/10 px-4 py-3 text-error">
						<div class="flex items-center gap-3">
							<CircleX />
							<span>{errorMessage}</span>
						</div>
					</div>
				{/if}

				<form
					class="mt-6 space-y-5"
					oninput={loginInactivity.recordActivity}
					onsubmit={handleSubmit}
				>
					<div class="form-control gap-2">
						{#if !scannerOnlyMode && !scannerOpen}
							<label class="label" for="username">
								<span class="label-text text-sm font-semibold">{m.username()} / Barcode</span>
							</label>
							<input
								id={usernameInputId}
								type="text"
								inputmode={loginMode === 'username_password_or_pin' && suppressIdentifierKeyboard
									? 'none'
									: 'text'}
								autocomplete="username"
								class="input-bordered input w-full input-lg"
								bind:value={username}
								onpointerdown={loginInactivity.recordActivity}
								{@attach captureUsernameInput}
								disabled={isLoading}
							/>
						{/if}
						{#if hasCameraToggle}
							<div class="flex flex-wrap items-center gap-3">
								<button
									type="button"
									class="btn btn-outline btn-sm"
									disabled={isLoading || scannerStatus === 'starting'}
									onclick={handleScannerButton}
								>
									{scannerOpen ? m.stop_camera() : m.start_with_camera()}
								</button>
								{#if scannerStatus === 'scanning'}
									<span class="text-xs text-base-content/60"> {m.point_the_camera()} </span>
								{/if}
							</div>
						{:else if scannerOnlyMode && scannerStatus === 'scanning'}
							<span class="text-xs text-base-content/60"> {m.point_the_camera()} </span>
						{/if}
						{#if supportsScanner && (scannerOpen || scannerOnlyMode)}
							<!-- The scanner sizes its video from the container width. -->
							<div
								class="mx-auto mt-4 rounded-2xl border border-base-300 bg-base-200/40 p-4 landscape:max-w-[max(27rem,66svh)]"
							>
								<div id={scannerElementId} class="overflow-hidden rounded-xl"></div>
								{#if scannerError}
									<p class="mt-3 text-xs text-error">{scannerError}</p>
									{#if scannerOnlyMode}
										<button
											type="button"
											class="btn mt-3 btn-outline btn-xs"
											disabled={isLoading || scannerStatus === 'starting'}
											onclick={handleScannerButton}
										>
											{m.start_with_camera()}
										</button>
									{/if}
								{/if}
							</div>
						{/if}
					</div>

					{#if requiresLoginSecret}
						<div class="form-control gap-2">
							<label class="label" for={loginSecretInputId}>
								<span class="label-text text-sm font-semibold">{loginSecretLabel}</span>
							</label>
							<input
								id={loginSecretInputId}
								type="password"
								autocomplete="current-password"
								class="input-bordered input w-full input-lg"
								bind:value={loginSecret}
								onpointerdown={loginInactivity.recordActivity}
								{@attach captureLoginSecretInput}
								disabled={isLoading}
								onkeydown={handleLoginSecretKeydown}
							/>
						</div>
					{/if}

					<IdleCountdownWarning
						remainingSeconds={isLoading || isHandlingScan ? undefined : countdownSeconds}
						onStay={loginInactivity.recordActivity}
						warningOnly
					/>
					<div class="modal-action mt-8 flex items-center justify-end gap-3">
						<button
							type="button"
							class="btn btn-ghost px-5"
							onclick={handleCancel}
							disabled={isLoading}
						>
							{m.cancel()}
						</button>
						{#if !scannerOnlyMode && !scannerOpen}
							<button class="btn px-6 btn-accent btn-lg" type="submit" disabled={isLoading}>
								{#if isLoading}
									<span class="loading loading-spinner"></span>
									{m.logging_in()}...
								{:else}
									{m.login()}
								{/if}
							</button>
						{/if}
					</div>
				</form>
			</div>
		</div>
	</div>
</div>
