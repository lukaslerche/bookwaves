<script module lang="ts">
	let nextReturnLookupId = 0;
</script>

<script lang="ts">
	import { resolve } from '$app/paths';
	import { openAccountAfterCheckout } from '../summary-navigation.js';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import ReturnCart from '#lib/components/ReturnCart.svelte';
	import RFIDItem from '#lib/components/RFIDItem.svelte';
	import CheckoutSummaryModal from '#lib/components/CheckoutSummaryModal.svelte';
	import { Check, BookUp, Info, RefreshCw, TriangleAlert, X } from '@lucide/svelte';
	import type { PageProps } from './$types';
	import { onDestroy, onMount, untrack } from 'svelte';
	import { fly, fade } from 'svelte/transition';
	import { flip } from 'svelte/animate';
	import { createReaderFromParams, getReaderConfigProblem } from '#lib/stores/reader-selection.js';
	import { getItem, returnItem } from '#lib/lms/lms.remote.js';
	import { clientLogger } from '#lib/client/logger.js';
	import {
		getCheckoutSession,
		startCheckoutSession,
		addSessionItem,
		clearCheckoutSession,
		type CheckoutSession
	} from '#lib/stores/checkout-session.js';
	import { m } from '#lib/paraglide/messages.js';
	import { createIdleCountdown } from '#lib/client/idle-countdown.js';
	import IdleCountdownWarning from '#lib/components/IdleCountdownWarning.svelte';
	import placeBooksDefaultImage from '#lib/assets/place_book.png';
	import { createReturnWorkflow, type ReturnView } from './return-workflow.js';

	let { data }: PageProps = $props();
	const idleTimeoutSeconds = untrack(() => data.checkoutConfig.idleTimeoutSeconds);
	const autoReturn = untrack(() => data.checkoutConfig.autoReturn);

	let showSummaryModal = $state(false);
	let countdownSeconds = $state<number | undefined>(undefined);
	let currentSession: CheckoutSession | null = $state(null);
	const missingReaderParams = $derived(
		!data.readerConfig.middlewareId || !data.readerConfig.readerId
	);
	const lmsType = $derived(data.lmsType ?? 'alma');
	const checkoutProfileId = $derived(
		data.checkoutProfileId ?? page.url.searchParams.get('checkout_profile_id')
	);
	const checkoutProfile = $derived(data.checkoutProfile ?? null);
	const checkoutProfileRequired = $derived(lmsType.toLowerCase() === 'alma');
	// The terminal the item is being returned at; return directives resolve from it.
	const checkoutContext = $derived(
		checkoutProfileId && checkoutProfileRequired ? { checkoutProfileId } : undefined
	);
	const readerConfigProblem = $derived(getReaderConfigProblem(data.readerConfig.middlewareType));
	let readerError: string | null = $state(null);
	const readerWarning = $derived(
		readerError ?? (missingReaderParams ? m.reader_configuration_missing_message() : null)
	);
	const checkoutProfileWarning = $derived.by(() => {
		if (!checkoutProfileRequired) return null;
		if (!checkoutProfileId) {
			return m.checkout_profile_missing_message();
		}
		if (!checkoutProfile) {
			return m.checkout_profile_not_found_message({ checkoutProfileId });
		}
		return null;
	});
	const workflowWarning = $derived(readerWarning ?? checkoutProfileWarning ?? null);
	const noMediaFoundImageUrl = $derived(
		data.checkoutConfig?.noMediaFoundImageUrl || placeBooksDefaultImage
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

	let view: ReturnView = $state.raw({ rows: [], busy: false, finishing: false });
	let selectionNotice = $state('');
	const workflow = createReturnWorkflow({
		autoReturn,
		getContext: () => checkoutContext,
		getWarning: () => workflowWarning,
		async lookup(barcode, context, refresh) {
			if (checkoutProfileRequired) {
				return await getItem({ barcode, context, returnLookupId: ++nextReturnLookupId });
			}
			const request = getItem({ barcode, context });
			if (refresh || !autoReturn) await request.refresh();
			return await request;
		},
		submit: (barcode, context) => returnItem({ barcode, context }),
		onChange: (next) => (view = next),
		onDetection: () => {
			selectionNotice = '';
			resetIdleCountdown();
		},
		onOutcome: (outcome) => {
			const session = getCheckoutSession();
			if (session?.type !== 'return' || session.startedAt !== currentSession?.startedAt) return;
			currentSession = addSessionItem(outcome);
		},
		onDone: () => (showSummaryModal = true)
	});

	function resetIdleCountdown(event?: Event) {
		if (view.finishing) return;
		idleCountdown.reset(event);
	}

	function stopIdleCountdown() {
		idleCountdown.stop();
		countdownSeconds = undefined;
	}

	function canConfirm(item: ReturnView['rows'][number]) {
		return item.canReturn && item.checkoutProfileId === checkoutContext?.checkoutProfileId;
	}

	function removeFromSelection(key: number) {
		if (workflow.remove(key)) selectionNotice = m.removed_from_checkout_selection();
	}

	onMount(() => {
		idleCountdown.start();
		const stored = getCheckoutSession();
		currentSession = stored?.type === 'return' ? stored : startCheckoutSession('return');
		workflow.restore(currentSession.items);

		// Create a reader instance from URL params or localStorage
		const reader = createReaderFromParams(
			data.readerConfig.middlewareId,
			data.readerConfig.readerId,
			data.readerConfig.middlewareUrl,
			data.readerConfig.middlewareType
		);

		if (!reader) {
			clientLogger.error(
				'No reader configured. Please configure a reader via URL params or admin page.'
			);
			readerError =
				readerConfigProblem === 'unknown_middleware_type'
					? m.reader_type_not_recognised_message({
							type: data.readerConfig.middlewareType ?? ''
						})
					: m.no_reader_found_while_returning_message();
			return;
		}

		readerError = null;

		workflow.monitor(reader);
	});

	onDestroy(() => {
		stopIdleCountdown();
		workflow.dispose();
	});

	function handleDoneClick() {
		stopIdleCountdown();
		workflow.finish();
	}

	function handleSummaryConfirm() {
		stopIdleCountdown();
		clearCheckoutSession();
		goto(resolve(`/checkout${page.url.search}` as '/checkout' | `/checkout?${string}`));
	}

	function handleIdleTimeout() {
		handleDoneClick();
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
		{#if workflowWarning}
			<div class="mb-6 alert alert-warning shadow-lg">
				<div>
					<strong>
						{readerConfigProblem ? m.reader_misconfigured() : m.configuration_missing()}.
					</strong>
					{workflowWarning}
					{m.contact_staff()}.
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
				<BookUp class="h-8 w-8 shrink-0 text-white" aria-hidden="true" />
				<div class="text-white">
					<h1 class="text-4xl font-bold drop-shadow-lg">{m.return_label()}</h1>
					<p class="text-base opacity-90">
						{autoReturn ? m.return_description() : m.manual_return_description()}
					</p>
				</div>
			</div>
			<div class="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center md:ml-auto">
				<IdleCountdownWarning remainingSeconds={countdownSeconds} onStay={resetIdleCountdown} />
				{#if !autoReturn}
					<button
						type="button"
						class="btn btn-lg btn-primary"
						onclick={workflow.returnAll}
						disabled={view.busy || view.finishing || !view.rows.some(canConfirm)}
					>
						{m.return_all_ready()}
					</button>
				{/if}
				<button
					type="button"
					class="btn shadow-xl btn-accent btn-lg"
					onclick={handleDoneClick}
					disabled={view.finishing}
				>
					{#if view.finishing && view.busy}
						<span class="loading loading-spinner"></span>{m.awaiting_lms_response_message()}
					{:else}
						<Check />{m.i_am_done()}
					{/if}
				</button>
			</div>
		</header>

		<div class="mb-8">
			<div class="card bg-base-100 shadow-2xl">
				<div class="card-body p-0">
					{#if !autoReturn}
						<p class={['px-4 pt-4 text-sm', { 'sr-only': !selectionNotice }]} role="status">
							{selectionNotice}
						</p>
					{/if}
					<ul>
						{#each view.rows as item (item.key)}
							<li
								class="border-t border-base-200"
								in:fly={{ y: -10, duration: 160 }}
								out:fade={{ duration: 120 }}
								animate:flip={{ duration: 200 }}
							>
								<div
									class="grid gap-4 p-4 hover:bg-base-200 md:grid-cols-[minmax(0,1fr)_max(18rem,36%)] md:items-center md:gap-6"
								>
									<div class="min-w-0">
										<RFIDItem
											item={item.tag}
											showBadges={false}
											showBin={false}
											showShelfmark={!data.checkoutConfig.hideShelfmarkOn.includes('return')}
											lookup={{ ...item.lookup, reload: () => workflow.reload(item.key) }}
										/>
									</div>
									<div class="min-w-0">
										{#if !autoReturn && item.status === 'checking'}
											{@const title =
												item.lookup.mediaItem?.title || item.tag.mediaId || item.tag.id}
											<div class="flex w-full flex-col gap-2">
												<p class="text-sm" aria-live="polite">
													{item.checkoutProfileId === checkoutContext?.checkoutProfileId
														? item.message
														: m.return_terminal_changed()}
												</p>
												<button
													type="button"
													class="btn btn-primary"
													aria-label={m.return_title({ title })}
													onclick={() => workflow.returnOne(item.key)}
													disabled={view.busy || view.finishing || !canConfirm(item)}
												>
													{m.return_label()}
												</button>
												<button
													type="button"
													class="btn btn-outline"
													aria-label={m.remove_title_from_return_selection({ title })}
													onclick={() => removeFromSelection(item.key)}
													disabled={view.finishing}
												>
													{m.remove_from_checkout_selection()}
												</button>
											</div>
										{:else if item.status === 'checking' || item.status === 'returning'}
											<div class="w-full px-4 py-3">
												<div class="flex flex-col gap-2">
													<div class="flex items-center gap-3">
														<span class="loading loading-md loading-spinner text-info"></span>
														<span class="text-left text-base">{item.message}</span>
													</div>
												</div>
											</div>
										{:else if item.status === 'success'}
											<div class="flex flex-col gap-3 py-2">
												<div
													class={[
														'flex items-center gap-2 text-lg font-semibold',
														item.returnWithoutLoan ? 'text-info' : 'text-success'
													]}
												>
													{#if item.returnWithoutLoan}
														<Info class="shrink-0" aria-hidden="true" />
													{:else}
														<Check class="shrink-0" aria-hidden="true" />
													{/if}
													<span class="text-left">{item.message}</span>
												</div>
												{#if item.rfidWarning || item.retrying}
													<div class="text-warning">
														{#if item.rfidWarning}
															<p class="flex items-start gap-2 text-left text-sm">
																<TriangleAlert class="size-4 shrink-0" aria-hidden="true" />
																{item.rfidWarning}
															</p>
														{/if}
														<button
															class="btn mt-2 btn-sm btn-warning"
															onclick={() => workflow.retrySecurity(item.key)}
															disabled={item.retrying ||
																!item.canRetry ||
																view.finishing ||
																(!autoReturn && view.busy)}
														>
															{#if item.retrying}
																<span class="loading loading-xs loading-spinner"></span>
																{m.retrying_rfid_security_update()}...
															{:else}
																<RefreshCw class="h-4 w-4" />
																{m.retry_rfid_security_update()}
															{/if}
														</button>
													</div>
												{/if}
												{#if item.directive}
													<ReturnCart directive={item.directive} prominent />
												{/if}
											</div>
										{:else if item.status === 'failed'}
											<div class="w-full px-4 py-4 text-base text-error">
												<div class="flex flex-col gap-2">
													<div class="flex items-center gap-2">
														<X class="shrink-0" aria-hidden="true" />
														<span class="font-semibold">{m.error()}</span>
													</div>
													<span class="text-left wrap-break-word">{item.message}</span>
												</div>
											</div>
										{/if}
									</div>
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
</div>

{#if showSummaryModal && currentSession}
	<CheckoutSummaryModal
		session={currentSession}
		{idleTimeoutSeconds}
		onConfirm={handleSummaryConfirm}
		onViewAccount={(signal) => openAccountAfterCheckout('return', page.url.search, signal)}
	/>
{/if}
