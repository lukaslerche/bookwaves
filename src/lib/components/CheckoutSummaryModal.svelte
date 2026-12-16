<script lang="ts">
	import ReturnCart from './ReturnCart.svelte';
	import IdleCountdownWarning from './IdleCountdownWarning.svelte';
	import type { CheckoutSession, SessionItem } from '#lib/stores/checkout-session.js';
	import { getItemIdentity, latestSessionItems } from '#lib/stores/checkout-session.js';
	import { Check, Info, TriangleAlert, X } from '@lucide/svelte';
	import { m } from '#lib/paraglide/messages.js';
	import { onDestroy, onMount, untrack } from 'svelte';
	import { createIdleCountdown } from '#lib/client/idle-countdown.js';

	type Props = {
		session: CheckoutSession;
		idleTimeoutSeconds: number;
		onConfirm: () => void;
		onViewAccount: (signal: AbortSignal) => Promise<void>;
	};

	let { session, idleTimeoutSeconds, onConfirm, onViewAccount }: Props = $props();
	const timeoutSeconds = untrack(() => idleTimeoutSeconds);
	let countdownSeconds = $state(timeoutSeconds);
	let leaving = $state(false);
	let accountError = $state(false);
	let openingAccount = $state(false);
	let accountNavigation: AbortController | undefined;

	const items = $derived(latestSessionItems(session.items));
	const acceptedItems = $derived(items.filter((item) => item.status === 'success'));
	const withoutLoan = (item: SessionItem) =>
		session.type === 'return' && item.returnWithoutLoan === true;
	const successfulItems = $derived(acceptedItems.filter((item) => !withoutLoan(item)));
	const noLoanItems = $derived(acceptedItems.filter(withoutLoan));
	const failedItems = $derived(items.filter((item) => item.status !== 'success'));

	const actionText = $derived(session.type === 'borrow' ? m.borrowed() : m.returned());

	const idleCountdown = createIdleCountdown({
		seconds: timeoutSeconds,
		onTick: (remainingSeconds) => {
			countdownSeconds = remainingSeconds;
		},
		onExpired: () => {
			handleConfirm();
		}
	});

	function handleConfirm() {
		if (leaving) return;
		leaving = true;
		accountNavigation?.abort();
		idleCountdown.stop();
		onConfirm();
	}

	async function handleViewAccount() {
		if (leaving || openingAccount) return;
		const controller = new AbortController();
		accountNavigation = controller;
		openingAccount = true;
		accountError = false;
		try {
			await onViewAccount(controller.signal);
		} catch {
			if (!controller.signal.aborted) accountError = true;
		} finally {
			openingAccount = false;
		}
	}

	onMount(() => {
		idleCountdown.start();
	});

	onDestroy(() => {
		accountNavigation?.abort();
		idleCountdown.stop();
	});
</script>

<dialog class="modal-open modal">
	<div class="modal-box max-w-3xl">
		<h3 class="mb-6 text-2xl font-bold">
			{session.type === 'borrow' ? m.borrow_label() : m.return_label()}
			{m.summary()}
		</h3>

		<div
			class="modal-action mt-0 mb-6 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
		>
			<IdleCountdownWarning remainingSeconds={countdownSeconds} onStay={idleCountdown.reset} />
			<div class="flex flex-wrap gap-2">
				<button
					type="button"
					class="btn btn-block btn-outline sm:w-auto"
					disabled={leaving || openingAccount}
					onclick={handleViewAccount}
				>
					{m.finish_and_view_account()}
				</button>
				<button
					type="button"
					class="btn btn-block btn-accent sm:w-auto"
					disabled={leaving}
					onclick={handleConfirm}
				>
					{acceptedItems.length > 0 ? m.finish_and_logout() : m.close()}
				</button>
			</div>
		</div>
		{#if accountError}
			<p class="mb-4 text-error" role="alert">{m.checkout_account_open_failed()}</p>
		{/if}

		{#each [{ group: successfulItems, withoutLoan: false }, { group: noLoanItems, withoutLoan: true }] as { group, withoutLoan } (withoutLoan)}
			{#if group.length > 0}
				<div class="mb-6">
					{#if withoutLoan}
						<h4 class="mb-3 text-lg font-semibold text-info">{m.items_not_on_loan()}</h4>
					{:else}
						<h4 class="mb-3 text-lg font-semibold text-success">
							{m.successfully()}
							{actionText}: {group.length}
							{group.length === 1 ? m.medium() : m.media()}
						</h4>
					{/if}

					<ul class="space-y-2">
						{#each group as item (getItemIdentity(item.rfidData))}
							{@const directive = session.type === 'return' ? item.directive : null}
							<li class="flex items-stretch gap-3 p-3">
								{#if withoutLoan}
									<span class="text-info"><Info aria-hidden="true" /></span>
								{:else}
									<span class="text-success"><Check aria-hidden="true" /></span>
								{/if}
								<div class="grid min-w-0 flex-1 grid-cols-[1fr_auto_auto] items-stretch gap-4">
									<div class="min-w-0">
										<p class="font-medium">
											{item.mediaItem?.title || 'Unknown Item'}
										</p>
										{#if item.mediaItem?.author}
											<p class="text-sm opacity-70">by {item.mediaItem.author}</p>
										{/if}
										{#if item.mediaItem?.date}
											<p class="mt-1 text-xs opacity-70">{item.mediaItem.date}</p>
										{/if}
										{#if withoutLoan}
											<p class="mt-2 text-sm text-info">{item.message}</p>
										{/if}
										{#if item.rfidWarning}
											<p class="mt-2 flex items-start gap-2 text-sm text-warning">
												<TriangleAlert class="size-4 shrink-0" aria-hidden="true" />
												{item.rfidWarning}
											</p>
										{/if}
									</div>
									<div
										class="flex items-center justify-center px-2 text-sm font-semibold {session.type ===
										'return'
											? 'text-base-content/90'
											: 'text-base-content/70'}"
									>
										{item.mediaItem?.shelfmark ?? '—'}
									</div>
									{#if directive}
										<div class="flex flex-col items-end justify-center gap-1">
											<ReturnCart {directive} />
											{#if directive.message}
												<p class="max-w-48 text-right text-sm text-base-content/90">
													{directive.message}
												</p>
											{/if}
										</div>
									{:else}
										<div></div>
									{/if}
								</div>
							</li>
						{/each}
					</ul>
				</div>
			{/if}
		{/each}

		{#if failedItems.length > 0}
			<div class="mb-6">
				<h4 class="mb-3 text-lg font-semibold text-error">
					{failedItems.length}
					{failedItems.length === 1 ? m.medium() : m.media()}
					{m.could_not_be_processed()}
				</h4>
				<ul class="space-y-2">
					{#each failedItems as item (getItemIdentity(item.rfidData))}
						<li class="flex items-stretch gap-3 p-3">
							<span class="text-error"><X aria-hidden="true" /></span>
							<div class="grid min-w-0 flex-1 grid-cols-[1fr_auto] items-stretch gap-4">
								<div class="min-w-0">
									<p class="font-medium">
										{item.mediaItem?.title || 'Unknown Item'}
									</p>
									{#if item.mediaItem?.author}
										<p class="text-sm opacity-70">by {item.mediaItem.author}</p>
									{/if}
									{#if item.mediaItem?.date}
										<p class="mt-1 text-xs opacity-70">{item.mediaItem.date}</p>
									{/if}
									<p class="mt-1 text-sm text-error">{item.message}</p>
								</div>
								<div
									class="flex items-center justify-center px-2 text-sm font-semibold text-base-content/70"
								>
									{item.mediaItem?.shelfmark ?? '—'}
								</div>
							</div>
						</li>
					{/each}
				</ul>
			</div>
		{/if}

		{#if acceptedItems.length === 0 && failedItems.length === 0}
			<div class="py-8 text-center">
				<p class="text-lg opacity-70">{m.no_items_processed()}.</p>
			</div>
		{/if}
	</div>
</dialog>
