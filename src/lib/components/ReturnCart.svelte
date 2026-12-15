<script lang="ts">
	import type { LmsReturnDirective } from '#lib/lms/lms.js';

	let { directive, prominent = false }: { directive: LmsReturnDirective; prominent?: boolean } =
		$props();

	let failedImage = $state<string>();

	function badgeClass(color?: string): string {
		switch (color) {
			case 'red':
				return 'badge-error';
			case 'green':
				return 'badge-success';
			case 'blue':
				return 'badge-info';
			case 'yellow':
				return 'badge-warning';
			default:
				return 'badge-neutral';
		}
	}
</script>

<div class={['flex flex-wrap items-center gap-2', prominent && 'gap-x-4']}>
	<span
		class={[
			'badge rounded-md px-4 badge-lg',
			badgeClass(directive.color),
			prominent && 'h-auto min-h-8 max-w-full py-1 text-lg wrap-break-word'
		]}
	>
		{directive.label}
	</span>
	{#if directive.image && directive.image !== failedImage}
		{@const image = directive.image}
		{#key image}
			<img
				src={image}
				alt=""
				width={prominent ? 96 : 48}
				height={prominent ? 128 : 64}
				class={['rounded object-contain', prominent ? 'h-32 w-24' : 'h-16 w-12']}
				onerror={() => (failedImage = image)}
			/>
		{/key}
	{/if}
	{#if prominent && directive.message}
		<p class="w-full text-lg font-semibold wrap-break-word">{directive.message}</p>
	{/if}
</div>
