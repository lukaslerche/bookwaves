<script lang="ts">
	import { isIdleCountdownWarning } from '#lib/client/idle-countdown.js';
	import { m } from '#lib/paraglide/messages.js';

	let {
		remainingSeconds,
		onStay,
		warningOnly = false
	}: { remainingSeconds?: number; onStay: () => void; warningOnly?: boolean } = $props();
	const warning = $derived(
		remainingSeconds !== undefined && isIdleCountdownWarning(remainingSeconds)
	);
</script>

<span class="sr-only" role="status">{warning ? m.idle_timeout_warning() : ''}</span>
{#if remainingSeconds !== undefined && (!warningOnly || warning)}
	<div class="flex flex-wrap items-center gap-2">
		<div class="text-sm font-semibold" role="timer">
			{m.idle_timeout()}: {remainingSeconds}s
		</div>
		{#if warning}
			<button type="button" class="btn btn-sm btn-warning" data-idle-reset onclick={() => onStay()}>
				{m.stay_here()}
			</button>
		{/if}
	</div>
{/if}
