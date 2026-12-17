<script lang="ts">
	import { resolve } from '$app/paths';
	import RFIDItem from '#lib/components/RFIDItem.svelte';
	import PageHeader from '#lib/components/PageHeader.svelte';
	import { AlertTriangle, CheckCircle, Eye, ShieldAlert, Lock } from '@lucide/svelte';
	import { onDestroy, onMount } from 'svelte';
	import { fly, fade } from 'svelte/transition';
	import { flip } from 'svelte/animate';
	import type { PageProps } from './$types';
	import { createReaderFromParams, getReaderConfigProblem } from '#lib/stores/reader-selection.js';
	import type { RFIDData } from '#lib/reader/interface.js';
	import { clientLogger } from '#lib/client/logger.js';
	import { m } from '#lib/paraglide/messages.js';

	let { data }: PageProps = $props();

	let detectedItems: Array<RFIDData> = $state([]);
	const compact = $derived(data.gateConfig.compact);
	const hasSecuredItems = $derived(detectedItems.some((item) => item.secured));
	// With the item list hidden, the red alarm box fills the screen down to the bottom
	const fillAlert = $derived(data.gateConfig.hideItemList && hasSecuredItems);
	const hasUnknownSecurity = $derived(
		detectedItems.some((item) => typeof item.secured !== 'boolean')
	);
	const statusSize = $derived(compact ? 'px-4 py-3 text-xl wrap-anywhere' : 'px-10 py-5 text-3xl');
	let showAllDetectedItems = $derived(data.gateConfig.showAllDetectedItems);
	let visibleItems = $derived(
		showAllDetectedItems ? detectedItems : detectedItems.filter((item) => item.secured)
	);
	const hasDetections = $derived(visibleItems.length > 0);
	let listTitle = $derived(showAllDetectedItems ? m.detected_items() : m.secured_items());
	let emptyMessage = $derived(
		showAllDetectedItems ? m.no_items_detected() : m.no_secured_items_detected()
	);
	let readerUnsubscribe: (() => void) | null = null;
	let audioElement: HTMLAudioElement | null = null;
	const missingReaderParams = $derived(
		!data.readerConfig.middlewareId || !data.readerConfig.readerId
	);
	let readerError: string | null = $state(null);
	const readerWarning = $derived(
		readerError ?? (missingReaderParams ? m.no_reader_found_message() : null)
	);
	// Distinguishes "no reader selected yet" (normal) from "the configured middleware's type is
	// not one BookWaves recognises" (a real configuration problem) so both stop reading as the
	// same reader_not_configured state.
	const readerConfigProblem = $derived(getReaderConfigProblem(data.readerConfig.middlewareType));

	// Keep secured items (and the red alarm) visible a bit longer after they leave the field
	const alarmHoldMs = $derived(data.gateConfig.alarmHoldMs);
	const pendingRemovals = new Map<string, ReturnType<typeof setTimeout>>();

	function playWarningSound() {
		if (audioElement) {
			audioElement.currentTime = 0;
			audioElement.play().catch((err) => clientLogger.error('Failed to play warning sound:', err));
		}
	}

	onMount(async () => {
		clientLogger.debug('Page data:', data);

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
					: m.no_reader_found_while_monitoring_message();
			return;
		}

		readerError = null;

		// Set up a callback to handle RFID events
		readerUnsubscribe = reader.startMonitoring((event) => {
			clientLogger.debug('Event type:', event.type);
			clientLogger.debug('Item:', event.item);

			switch (event.type) {
				case 'added':
					clientLogger.info('New item detected:', event.item.id);
					// Item is back in the field: cancel a pending delayed removal
					clearTimeout(pendingRemovals.get(event.item.id));
					pendingRemovals.delete(event.item.id);
					detectedItems = [event.item, ...detectedItems.filter((i) => i.id !== event.item.id)];
					// Play warning sound if item is secured
					if (event.item.secured) {
						playWarningSound();
					}
					break;
				case 'removed': {
					clientLogger.info('Item removed:', event.item.id);
					const removedId = event.item.id;
					const wasSecured = detectedItems.find((i) => i.id === removedId)?.secured;
					if (wasSecured) {
						// Keep the secured item (and the alarm) for ALARM_HOLD_MS
						clearTimeout(pendingRemovals.get(removedId));
						pendingRemovals.set(
							removedId,
							setTimeout(() => {
								pendingRemovals.delete(removedId);
								detectedItems = detectedItems.filter((i) => i.id !== removedId);
							}, alarmHoldMs)
						);
					} else {
						detectedItems = detectedItems.filter((i) => i.id !== removedId);
					}
					break;
				}
				case 'updated':
				case 'stable':
				case 'unstable':
					clientLogger.info('Item updated:', event.item.id);
					detectedItems = detectedItems.map((i) => (i.id === event.item.id ? event.item : i));
					break;
			}
		});
	});

	onDestroy(() => {
		if (readerUnsubscribe) {
			readerUnsubscribe();
			readerUnsubscribe = null;
		}
		pendingRemovals.forEach((timer) => clearTimeout(timer));
		pendingRemovals.clear();
	});
</script>

{#snippet returnToDeskAlert()}
	{#if hasSecuredItems}
		<div
			class={[
				'alert border-4 border-white alert-error text-white shadow-2xl',
				!compact && 'mt-8',
				fillAlert && 'flex-1'
			]}
		>
			<AlertTriangle class="h-16 w-16 shrink-0" />
			<div>
				<p class="text-4xl font-bold">{m.please_return_to_desk()}</p>
				<p class="mt-2 text-2xl">{m.please_return_to_desk_text()}</p>
			</div>
		</div>
	{/if}
{/snippet}

<!-- Warning sound audio element -->
<audio bind:this={audioElement}>
	<source src="/warning.mp3" type="audio/mpeg" />
	<source src="/warning.ogg" type="audio/ogg" />
</audio>

<div class={['app-page-bg-gate min-h-screen p-8', fillAlert && 'flex flex-col']}>
	<div
		class={[
			'mx-auto max-w-7xl',
			compact &&
				hasDetections &&
				'lg:grid lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] lg:items-start lg:gap-x-8',
			fillAlert && 'flex w-full flex-1 flex-col'
		]}
	>
		{#if readerWarning}
			<div class="mb-6 alert alert-warning shadow-lg lg:col-span-2">
				<div>
					<strong>
						{readerConfigProblem === 'unknown_middleware_type'
							? m.reader_misconfigured()
							: m.reader_not_configured()}.
					</strong>
					{readerWarning}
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
		<div class={compact ? 'min-w-0 wrap-anywhere' : 'contents'}>
			<PageHeader title={m.gate_label()} showLogo variant={compact ? 'compact' : 'default'} />

			<div class="mb-8 flex items-center justify-center">
				{#if hasSecuredItems}
					<div
						class="flex animate-pulse items-center gap-3 rounded-box border-4 border-white bg-error font-bold text-white shadow-2xl {statusSize}"
					>
						<ShieldAlert class="h-12 w-12" />
						<span>{m.secured_item_detected()}</span>
					</div>
				{:else if hasDetections && !hasUnknownSecurity}
					<div
						class="flex items-center gap-3 rounded-box border-4 border-white bg-success font-bold text-white shadow-2xl {statusSize}"
					>
						<CheckCircle class="h-10 w-10" />
						<span>{m.all_clear()}</span>
					</div>
				{:else}
					<div
						class="flex items-center gap-3 rounded-box border-4 border-white/50 bg-base-300 font-bold opacity-80 shadow-2xl {statusSize}"
					>
						<Eye class="h-10 w-10" />
						<span>{hasUnknownSecurity ? m.security_bit_state_unknown() : m.monitoring()}</span>
					</div>
				{/if}
			</div>
		</div>

		{#if !compact || hasDetections}
			<div class={[compact ? 'flex min-w-0 flex-col gap-4' : 'contents', fillAlert && 'flex-1 lg:self-stretch']}>
				{#if compact}
					{@render returnToDeskAlert()}
				{/if}
				{#if !data.gateConfig.hideItemList}
					<div class="card bg-base-100 shadow-2xl">
						<div class="card-body p-0">
							<ul class="">
								<li class="menu-title px-8 py-6 text-xl opacity-70">
									<span class="text-2xl">{listTitle}</span>
								</li>
								{#each visibleItems as item (item.id)}
									<li
										class="border-t border-base-200"
										in:fly={{ y: -10, duration: 160 }}
										out:fade={{ duration: 120 }}
										animate:flip={{ duration: 200 }}
									>
										<div class="p-6 hover:bg-base-200 {item.secured ? 'bg-error/10' : ''}">
											<RFIDItem
												{item}
												highlight={item.secured}
												showBadges={false}
												showBin={false}
												showCover={!compact}
												showShelfmark={data.gateConfig.showShelfmark}
											/>
										</div>
									</li>
								{:else}
									<li class="px-8 py-16 text-center">
										<div class="flex flex-col items-center gap-6 opacity-60">
											<Lock class="h-24 w-24 text-base-content/30" />
											<p class="text-3xl font-semibold">{emptyMessage}</p>
											<p class="text-xl">
												{showAllDetectedItems
													? m.gate_is_clear()
													: hasUnknownSecurity
														? m.security_bit_state_unknown()
														: m.no_secured_items_require_attention()}
											</p>
										</div>
									</li>
								{/each}
							</ul>
						</div>
					</div>
				{/if}
			</div>
		{/if}

		{#if !compact}
			{@render returnToDeskAlert()}
		{/if}
	</div>
</div>
