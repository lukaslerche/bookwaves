<script lang="ts">
	import type { LmsReturnDirective } from '#lib/lms/lms.js';

	let { directive, prominent = false }: { directive: LmsReturnDirective; prominent?: boolean } =
		$props();

	let failedImage = $state<string>();
</script>

<div class={['flex items-center', prominent ? 'gap-4' : 'flex-wrap gap-2']}>
	<div class={prominent ? 'min-w-0 flex-1 wrap-break-word' : 'max-w-full wrap-break-word'}>
		<span class={['font-semibold text-base-content', prominent ? 'text-xl' : 'text-base']}>
			{directive.label}
		</span>
		{#if prominent && directive.message}
			<p class="mt-1 text-lg leading-snug">{directive.message}</p>
		{/if}
	</div>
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
</div>
