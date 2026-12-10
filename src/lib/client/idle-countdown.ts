export function isIdleCountdownWarning(remainingSeconds: number) {
	return remainingSeconds > 0 && remainingSeconds <= 20;
}

function isStayHereControl(target: EventTarget | null) {
	return target instanceof Element && target.closest('[data-idle-reset]') !== null;
}

export type IdleCountdownOptions = {
	seconds: number;
	onTick?: (remainingSeconds: number) => void;
	onExpired: () => void;
};

export function createIdleCountdown(options: IdleCountdownOptions) {
	const totalSeconds = options.seconds;
	let remainingSeconds = totalSeconds;
	let interval: ReturnType<typeof setInterval> | null = null;
	let expired = false;

	function emitTick() {
		options.onTick?.(remainingSeconds);
	}

	function stop() {
		if (interval === null) return;
		clearInterval(interval);
		interval = null;
	}

	function expire() {
		if (expired) return;
		expired = true;
		stop();
		remainingSeconds = 0;
		emitTick();
		options.onExpired();
	}

	function start() {
		stop();
		expired = false;
		remainingSeconds = totalSeconds;
		emitTick();

		interval = setInterval(() => {
			remainingSeconds = Math.max(0, remainingSeconds - 1);
			if (remainingSeconds === 0) {
				expire();
			} else {
				emitTick();
			}
		}, 1000);
	}

	function reset(event?: Event) {
		if (interval === null) return;
		if (event && isIdleCountdownWarning(remainingSeconds)) {
			if (event instanceof KeyboardEvent && event.key === 'Tab') {
				// Check after native focus movement so we don't remove the button before Tab reaches it.
				const activeInterval = interval;
				setTimeout(() => {
					if (interval === activeInterval && !isStayHereControl(document.activeElement)) reset();
				}, 0);
				return;
			}
			if (event.type !== 'wheel' && isStayHereControl(event.target)) return;
		}
		start();
	}

	return {
		start,
		reset,
		stop,
		getTotalSeconds: () => totalSeconds,
		getRemainingSeconds: () => remainingSeconds
	};
}
