<script lang="ts">
	import type { PageProps } from './$types';
	import { onMount } from 'svelte';
	import type { MediaItem } from '#lib/lms/lms.js';
	import * as lms from '#lib/lms/lms.remote.js';
	import { clientLogger } from '#lib/client/logger.js';
	import { m } from '#lib/paraglide/messages.js';
	import { Info } from '@lucide/svelte';

	let { data }: PageProps = $props();
	let username = $state('');
	let loginSecret = $state('');
	let loginStatus = $state('');
	let accountResult = $state('');
	let mediaId = $state('');
	let mediaResult = $state<MediaItem | null>(null);
	let borrowResult = $state('');
	let returnResult = $state('');
	let testResult = $state('');
	let feesResult = $state<number | null>(null);
	let busyAction = $state<string | null>(null);
	let library = $state('');
	let circDesk = $state('');
	const loginSecretLabel = $derived(
		data.loginMode === 'username_password_or_pin' ? 'Password or PIN' : 'Password'
	);
	const loginSecretHelp = $derived(
		data.loginMode === 'username_password_or_pin'
			? 'Tests PIN first, then Alma password fallback.'
			: 'Optional for login modes that do not require a password.'
	);

	onMount(() => {
		library = data.checkoutProfiles?.[0]?.library ?? '';
		circDesk = data.checkoutProfiles?.[0]?.circulation_desk ?? '';
	});

	async function run<T>(actionLabel: string, fn: () => Promise<T>): Promise<T | null> {
		busyAction = actionLabel;
		try {
			return await fn();
		} catch (error) {
			clientLogger.error(error);
			return null;
		} finally {
			busyAction = null;
		}
	}

	const handleLogin = async () => {
		await run('login', async () => {
			const ok = await lms.adminLoginUser({
				user: username,
				loginSecret: loginSecret || undefined
			});
			loginStatus = ok ? `${m.logged_in_as()} ${username}` : m.login_failed();
		});
	};

	const handleLogout = async () => {
		await run('logout', async () => {
			await lms.adminLogoutUser();
			loginStatus = m.logged_out();
			accountResult = '';
			mediaResult = null;
			borrowResult = '';
			returnResult = '';
			testResult = '';
			feesResult = null;
		});
	};

	const handleAccount = async () => {
		await run('account', async () => {
			try {
				const account = await lms.adminGetAccount();
				accountResult = JSON.stringify(account, null, 2);
			} catch (error) {
				clientLogger.error(error);
				accountResult = 'Error fetching account';
			}
		});
	};

	const handleMediaLookup = async () => {
		await run('media', async () => {
			mediaResult = await lms.getItem({ barcode: mediaId });
		});
	};

	const handleLend = async () => {
		await run('lend', async () => {
			const result = await lms.adminBorrowItem({
				barcode: mediaId,
				context: { library, circDesk }
			});
			if (result.ok) {
				const title = result.item?.title || result.item?.barcode || mediaId;
				borrowResult = `${m.borrow_succeeded()}${title ? `: ${title}` : ''}`;
			} else {
				const details = result.errors?.length ? ` (${result.errors.join('; ')})` : '';
				borrowResult = `${m.borrow_failed()}: ${result.reason}${details}`;
			}
		});
	};

	const handleReturn = async () => {
		await run('return', async () => {
			const result = await lms.adminReturnItem({
				barcode: mediaId,
				context: { library, circDesk }
			});
			if (result.ok) {
				const title = result.item?.title || result.item?.barcode || mediaId;
				returnResult = `${m.return_succeeded()}${title ? `: ${title}` : ''}`;
			} else {
				const details = result.errors?.length ? ` (${result.errors.join('; ')})` : '';
				returnResult = `${m.return_failed()}: ${result.reason}${details}`;
			}
		});
	};

	const handleTestApi = async () => {
		await run('test', async () => {
			const ok = await lms.getHealth();
			testResult = ok.result
				? m.lms_reachable()
				: `${m.lms_unreachable()}: ${ok.reason || 'unknown reason'}`;
		});
	};
</script>

<div class="app-page-bg-admin min-h-full p-8">
	<div class="mx-auto max-w-5xl">
		<h1 class="mb-8 text-4xl font-bold">{m.admin_label()}</h1>

		<div class="grid gap-6">
			<div class="card bg-base-100 shadow-xl">
				<div class="card-body">
					<h2 class="card-title text-2xl">{m.system_configuration()}</h2>

					<div class="mt-4 space-y-6">
						<!-- LMS Configuration -->
						<div>
							<h3 class="mb-2 text-xl font-semibold">{m.lms_configuration()}</h3>
							<div class="rounded-lg bg-base-200 p-4">
								<div class="grid grid-cols-2 gap-2">
									<div class="font-semibold">{m.type()}:</div>
									<div>{data.lmsType}</div>
									<div class="font-semibold">API Key:</div>
									<div class="font-mono text-sm">
										{data.lmsApiKeyMasked}
									</div>
								</div>
							</div>
						</div>

						<!-- Middleware configuration problems -->
						{#if data.middlewareConfigProblems.length > 0}
							<div>
								<h3 class="mb-2 text-xl font-semibold text-error">
									{m.configuration_problem_heading()}
								</h3>
								<div class="space-y-2">
									{#each data.middlewareConfigProblems as problem (problem.id)}
										<div class="alert alert-error">
											<Info />
											<span>{problem.message}</span>
										</div>
									{/each}
								</div>
							</div>
						{/if}

						<!-- Middleware Instances & Readers -->
						<div>
							<h3 class="mb-2 text-xl font-semibold">{m.middleware_instances()} & {m.readers()}</h3>
							<div class="space-y-4">
								{#each data.middlewareReaders as { instance, readers, error } (instance.id)}
									<div class="rounded-lg bg-base-200 p-4">
										<div class="mb-3 grid grid-cols-2 gap-2 border-b border-base-300 pb-3">
											<div class="font-semibold">Middleware ID:</div>
											<div>{instance.id}</div>
											<div class="font-semibold">Type:</div>
											<div>{instance.type}</div>
											<div class="font-semibold">URL:</div>
											<div class="font-mono text-sm">{instance.url}</div>
										</div>

										<div class="mt-3">
											<h4 class="mb-2 text-sm font-semibold">{m.readers()}:</h4>
											<div class="space-y-2">
												{#each readers as reader (reader.name)}
													{@const antennaCount = reader.antennas?.length ?? 0}
													<div class="rounded-md border border-base-300 bg-base-100 p-3">
														<div class="flex items-center gap-2">
															<span class="font-medium">{reader.name}</span>
															<span class="badge badge-sm">{reader.mode}</span>
															<span
																class={`inline-block h-2 w-2 rounded-full ${reader.isConnected ? 'bg-success' : 'bg-error'}`}
																title={reader.isConnected ? m.connected() : m.offline()}
															></span>
														</div>
														<div class="mt-1 text-xs text-base-content/60">
															{reader.address}:{reader.port} | {antennaCount} antenna{antennaCount !==
															1
																? 's'
																: ''}
															{#if reader.antennas?.length}
																<span class="ml-1">({reader.antennas.join(', ')})</span>
															{/if}
														</div>
													</div>
												{:else}
													{#if error}
														<div class="alert text-sm alert-error">
															<span>{error}</span>
														</div>
													{:else}
														<div class="text-sm text-base-content/60 italic">
															{m.no_readers_available()}
														</div>
													{/if}
												{/each}
											</div>
										</div>
									</div>
								{/each}
							</div>
						</div>
					</div>
				</div>
			</div>

			<div class="card bg-base-100 shadow-xl">
				<div class="card-body space-y-6">
					<div class="flex items-center justify-between gap-3">
						<div>
							<h2 class="card-title text-2xl">{m.lms_test_console()}</h2>
							<p class="text-sm text-base-content/70">
								{m.lms_test_console_text()}
							</p>
						</div>
						{#if busyAction}
							<div class="badge badge-lg badge-info">{busyAction}…</div>
						{/if}
					</div>

					<div class="grid gap-6 lg:grid-cols-2">
						<div class="space-y-4">
							<div class="rounded-lg border border-base-200 bg-base-200/50 p-4">
								<h3 class="mb-3 text-lg font-semibold">{m.session()}</h3>
								<label class="form-control w-full">
									<span class="label-text font-semibold">{m.username()}</span>
									<input
										type="text"
										bind:value={username}
										aria-label="Username"
										class="input-bordered input w-full"
									/>
								</label>
								<label class="form-control w-full">
									<span class="label-text font-semibold">{loginSecretLabel}</span>
									<input
										type="password"
										bind:value={loginSecret}
										aria-label={loginSecretLabel}
										class="input-bordered input w-full"
									/>
									<span class="label-text-alt text-base-content/60">{loginSecretHelp}</span>
								</label>
								<div class="mt-2 flex flex-wrap gap-3">
									<button class="btn btn-primary" onclick={handleLogin} disabled={!!busyAction}>
										{m.login()}
									</button>
									<button class="btn" onclick={handleLogout} disabled={!!busyAction}>
										{m.logout()}
									</button>
									{#if loginStatus}
										<span class="text-sm font-semibold text-success">{loginStatus}</span>
									{/if}
								</div>
							</div>

							<div class="rounded-lg border border-base-200 bg-base-200/50 p-4">
								<h3 class="mb-3 text-lg font-semibold">{m.account()}</h3>
								<button class="btn btn-secondary" onclick={handleAccount} disabled={!!busyAction}>
									{m.get_account()}
								</button>
								{#if accountResult}
									<pre
										class="mt-3 max-h-64 overflow-auto rounded-lg bg-base-300/80 p-3 text-sm">{accountResult}</pre>
								{/if}
							</div>
						</div>

						<div class="space-y-4">
							<div class="rounded-lg border border-base-200 bg-base-200/50 p-4">
								<h3 class="mb-3 text-lg font-semibold">{m.items()}</h3>
								<label class="form-control w-full">
									<span class="label-text font-semibold">Media ID / Barcode</span>
									<input
										type="text"
										bind:value={mediaId}
										aria-label="Media id"
										class="input-bordered input w-full"
									/>
								</label>
								<div class="mt-2 grid gap-3 sm:grid-cols-2">
									<label class="form-control w-full">
										<span class="label-text font-semibold">{m.library()}</span>
										<input
											type="text"
											bind:value={library}
											aria-label="Library"
											class="input-bordered input w-full"
										/>
									</label>
									<label class="form-control w-full">
										<span class="label-text font-semibold">{m.circulation_desk()}</span>
										<input
											type="text"
											bind:value={circDesk}
											aria-label="Circulation desk"
											class="input-bordered input w-full"
										/>
									</label>
								</div>
								<div class="mt-2 flex flex-wrap gap-3">
									<button
										class="btn btn-accent"
										onclick={handleMediaLookup}
										disabled={!!busyAction}
									>
										{m.lookup()}
									</button>
									<button class="btn btn-success" onclick={handleLend} disabled={!!busyAction}>
										{m.borrow()}
									</button>
									<button class="btn btn-warning" onclick={handleReturn} disabled={!!busyAction}>
										{m.return()}
									</button>
								</div>
								{#if mediaResult}
									<pre
										class="mt-3 max-h-64 overflow-auto rounded-lg bg-base-300/80 p-3 text-sm">{JSON.stringify(
											mediaResult,
											null,
											2
										)}</pre>
								{/if}
								{#if borrowResult}
									<p class="text-sm font-semibold text-success">{borrowResult}</p>
								{/if}
								{#if returnResult}
									<p class="text-sm font-semibold text-success">{returnResult}</p>
								{/if}
							</div>

							<div class="rounded-lg border border-base-200 bg-base-200/50 p-4">
								<h3 class="mb-3 text-lg font-semibold">{m.utilities()}</h3>
								<div class="flex flex-wrap gap-3">
									<button class="btn btn-info" onclick={handleTestApi} disabled={!!busyAction}>
										Test LMS API
									</button>
								</div>
								{#if testResult}
									<p class="mt-2 text-sm font-semibold text-success">{testResult}</p>
								{/if}
								{#if feesResult !== null}
									<p class="mt-1 text-sm font-semibold text-success">{m.fees()}: {feesResult}</p>
								{/if}
							</div>
						</div>
					</div>
				</div>
			</div>
		</div>
	</div>
</div>
