import { createIdleCountdown, type IdleCountdownOptions } from './idle-countdown.js';

type LoginInactivityOptions = Omit<IdleCountdownOptions, 'seconds'> & { seconds?: number };

export function createLoginInactivity({ seconds, onTick, onExpired }: LoginInactivityOptions) {
	let closed = false;
	let pending = 0;
	const countdown =
		seconds === undefined
			? undefined
			: createIdleCountdown({
					seconds,
					onTick,
					onExpired: () => {
						close();
						onExpired();
					}
				});

	function recordActivity() {
		if (!closed && pending === 0) countdown?.start();
	}

	// A camera scan can validate an identifier and then submit the login before it settles.
	async function duringAuthentication<T>(work: () => Promise<T>): Promise<T> {
		pending++;
		countdown?.stop();
		try {
			return await work();
		} finally {
			pending--;
			recordActivity();
		}
	}

	function close() {
		closed = true;
		countdown?.stop();
	}

	return { recordActivity, duringAuthentication, close };
}
