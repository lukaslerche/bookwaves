<script module lang="ts">
	let nextBookInfoLookupId = 0;
</script>

<script lang="ts">
	import { resolve } from '$app/paths';
	import RFIDItem from '#lib/components/RFIDItem.svelte';
	import { BookSearch } from '@lucide/svelte';
	import type { PageProps } from './$types';
	import { onDestroy, onMount, untrack } from 'svelte';
	import { fly, fade } from 'svelte/transition';
	import { flip } from 'svelte/animate';
	import { createReaderFromParams, getReaderConfigProblem } from '#lib/stores/reader-selection.js';
	import { getItem } from '#lib/lms/lms.remote.js';
	import { monitorBookInfo, type BookInfoRow } from './book-info-observation.js';
	import { page } from '$app/state';
	import { clientLogger } from '#lib/client/logger.js';
	import { m } from '#lib/paraglide/messages.js';
	import { afterNavigate, goto } from '$app/navigation';
	import { createIdleCountdown } from '#lib/client/idle-countdown.js';
	import IdleCountdownWarning from '#lib/components/IdleCountdownWarning.svelte';
	import placeBooksDefaultImage from '#lib/assets/place_book.png';

	let { data }: PageProps = $props();
	const idleTimeoutSeconds = untrack(() => data.checkoutConfig.idleTimeoutSeconds);
	let rows: BookInfoRow[] = $state.raw([]);
	const mode = $derived(data.checkoutConfig.securitySync);
	const securityMessages = {
		checking: m.book_info_security_checking,
		match: m.book_info_security_match,
		mismatch: m.book_info_security_mismatch,
		unknown: m.book_info_security_unknown,
		syncing: m.book_info_security_syncing,
		synced: m.book_info_security_synced,
		'not-ready': m.book_info_security_not_ready,
		rejected: m.book_info_security_rejected,
		failed: m.book_info_security_failed,
		unconfirmed: m.book_info_security_unconfirmed
	};
	let countdownSeconds = $state<number | undefined>(undefined);
	const missingReaderParams = $derived(
		!data.readerConfig.middlewareId || !data.readerConfig.readerId
	);
	let readerError: string | null = $state(null);
	const readerWarning = $derived(
		readerError ?? (missingReaderParams ? m.reader_configuration_missing_message() : null)
	);
	// Distinguishes "no reader selected yet" (normal) from "the configured middleware's type is
	// not one BookWaves recognises" (a real configuration problem) so both stop reading as the
	// same reader_not_configured state.
	const readerConfigProblem = $derived(getReaderConfigProblem(data.readerConfig.middlewareType));
	const noMediaFoundImageUrl = $derived(
		data.checkoutConfig?.noMediaFoundImageUrl || placeBooksDefaultImage
	);

	// Get current query string to preserve reader config
	let queryString = $derived(page.url.search);

	// For items not on loan, Buchinfo shows the return cart for this terminal.
	const lmsType = $derived(data.lmsType ?? 'alma');
	const checkoutProfileId = $derived(
		data.checkoutProfileId ?? page.url.searchParams.get('checkout_profile_id')
	);
	const checkoutContext = $derived(
		checkoutProfileId && lmsType.toLowerCase() === 'alma' ? { checkoutProfileId } : undefined
	);

	const idleCountdown = createIdleCountdown({
		seconds: idleTimeoutSeconds,
		onTick: (remainingSeconds) => {
			countdownSeconds = remainingSeconds;
		},
		onExpired: () => {
			handleIdleTimeout();
		}
	});

	function resetIdleCountdown(event?: Event) {
		idleCountdown.reset(event);
	}

	function stopIdleCountdown() {
		idleCountdown.stop();
		countdownSeconds = undefined;
	}

	let monitoring: ReturnType<typeof monitorBookInfo> | undefined;
	let monitoringKey: string | undefined;
	let monitoringProfile: string | undefined;

	onMount(() => {
		idleCountdown.start();
		if (mode === 'off') monitorReader();
	});
	onDestroy(() => {
		stopIdleCountdown();
		monitoring?.stop();
	});

	// Keep off mount-only, but rebind or disarm live evidence on an in-place navigation.
	let monitoringMode: typeof mode | undefined;
	afterNavigate(() => {
		if (mode !== 'off' || (monitoringMode && monitoringMode !== 'off')) monitorReader();
	});

	function bindingKey() {
		return JSON.stringify([data.readerConfig, mode, data.lmsType]);
	}

	function monitorReader() {
		const { middlewareId, readerId, middlewareUrl, middlewareType } = data.readerConfig;
		const profile = checkoutContext?.checkoutProfileId;
		const key = bindingKey();
		if (monitoringKey === key) {
			if (monitoringProfile !== profile) {
				monitoringProfile = profile;
				monitoring?.refresh();
			}
			return;
		}
		monitoringKey = key;
		monitoringProfile = profile;
		monitoringMode = mode;
		monitoring?.stop();
		monitoring = undefined;
		rows = [];
		const reader = createReaderFromParams(middlewareId, readerId, middlewareUrl, middlewareType);

		if (!reader) {
			clientLogger.error(
				'No reader configured. Please configure a reader via URL params or admin page.'
			);
			readerError =
				readerConfigProblem === 'unknown_middleware_type'
					? m.reader_type_not_recognised_message({
							type: data.readerConfig.middlewareType ?? ''
						})
					: m.no_reader_found_while_listing_message();
			return;
		}

		readerError = null;

		monitoring = monitorBookInfo({
			reader,
			mode,
			origin: { middlewareId, readerId, middlewareType: middlewareType?.toLowerCase() },
			alma: data.lmsType === 'alma',
			lookup: (barcode, includeLoanEvidence) =>
				getItem({
					barcode,
					context: checkoutContext,
					bookInfoLookup: { id: ++nextBookInfoLookupId, includeLoanEvidence }
				}),
			onChange: (value) => (rows = value),
			onDiscrepancy: (entry) => clientLogger.warn('Book Info RFID security discrepancy', entry),
			isCurrent: () =>
				bindingKey() === key && monitoringProfile === checkoutContext?.checkoutProfileId
		});
	}

	function handleIdleTimeout() {
		stopIdleCountdown();
		goto(resolve(`/checkout${queryString}` as '/checkout' | `/checkout?${string}`));
	}
</script>

<svelte:window
	onpointerdown={resetIdleCountdown}
	onkeydown={resetIdleCountdown}
	onwheel={resetIdleCountdown}
	ontouchstart={resetIdleCountdown}
/>

<div class="app-page-bg-checkout min-h-screen p-8">
	<div class="mx-auto max-w-6xl">
		{#if readerWarning}
			<div class="mb-6 alert alert-warning shadow-lg">
				<div>
					<strong>
						{readerConfigProblem === 'unknown_middleware_type'
							? m.reader_misconfigured()
							: m.reader_not_configured()}
					</strong>
					{readerWarning}
					{m.contact_staff()}
				</div>
				<a
					class="btn btn-ghost btn-sm"
					href={resolve(`?middleware_id=mock1&reader_id=MockReader1`)}
					onclick={(event) => {
						event.preventDefault();
						location.assign('?middleware_id=mock1&reader_id=MockReader1');
					}}
				>
					MOCK
				</a>
			</div>
		{/if}
		<header
			class="mb-8 flex flex-col gap-4 rounded-2xl bg-base-100/10 p-6 shadow-lg backdrop-blur-sm md:flex-row md:items-center md:justify-between"
		>
			<div class="flex items-center gap-4">
				<div class="rounded-2xl bg-base-100/20 p-3 text-white shadow-lg">
					<BookSearch class="h-8 w-8" />
				</div>
				<div class="text-white">
					<h1 class="text-4xl font-bold drop-shadow-lg">{m.list_label()}</h1>
					<p class="text-base opacity-90">{m.list_description()}</p>
				</div>
			</div>
			<div class="flex flex-col gap-3 sm:flex-row sm:items-center md:ml-auto">
				<IdleCountdownWarning remainingSeconds={countdownSeconds} onStay={resetIdleCountdown} />
				<a
					href={resolve(`/checkout${queryString}` as '/checkout' | `/checkout?${string}`)}
					class="btn shadow-xl btn-accent btn-lg"
					onclick={stopIdleCountdown}
				>
					← {m.back()}
				</a>
			</div>
		</header>

		<div class="card mb-8 bg-base-100 shadow-2xl">
			<div class="card-body p-0">
				<ul class="">
					<!--<li class="menu-title px-6 py-4 text-base opacity-70">
						<span class="text-lg">{m.on_device()}</span>
					</li>-->
					{#each rows as { key, item, lookup, securityStatus } (key)}
						<li
							class="border-t border-base-200"
							in:fly={{ y: -10, duration: 160 }}
							out:fade={{ duration: 120 }}
							animate:flip={{ duration: 200 }}
						>
							<div class="p-4 hover:bg-base-200">
								<RFIDItem
									{item}
									{lookup}
									showBadges={false}
									showLoanStatus
									showShelfmark={!data.checkoutConfig.hideShelfmarkOn.includes('list')}
									{checkoutContext}
								/>
								{#if securityStatus}
									<p
										role="status"
										class="mt-2 text-sm {[
											'mismatch',
											'not-ready',
											'rejected',
											'failed',
											'unconfirmed'
										].includes(securityStatus)
											? 'rounded-box bg-warning px-3 py-1 font-semibold text-warning-content'
											: 'text-base-content/80'}"
									>
										{securityMessages[securityStatus]()}
									</p>
								{/if}
							</div>
						</li>
					{:else}
						<li class="px-6 py-6 text-center">
							<div class="flex flex-col items-center gap-4">
								<div class="flex flex-col items-center gap-4">
									<p class="text-lg">{m.place_items_on_the_reader_to_begin()}</p>
								</div>
								<img
									src={noMediaFoundImageUrl}
									alt={m.place_items_on_the_reader_to_begin()}
									class="max-h-120 min-h-96 max-w-xl rounded-2xl object-cover shadow-lg"
									loading="lazy"
								/>
							</div>
						</li>
					{/each}
				</ul>
			</div>
		</div>
	</div>
</div>
