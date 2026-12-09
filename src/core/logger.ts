/** Where the library reports what it does not throw: an unexpected status it recovered
 *  from, a throttle it backed off from, a fallback it took. `console` satisfies it. */
export interface Logger {
	debug(message: string, context?: Record<string, unknown>): void;
	warn(message: string, context?: Record<string, unknown>): void;
}

function noop(): void {}

/** The default: says nothing. */
export const silentLogger: Logger = Object.freeze({ debug: noop, warn: noop });

function isThenable(value: unknown): value is { then(resolved: undefined, rejected: () => void): unknown } {
	return (
		(typeof value === 'object' || typeof value === 'function') &&
		value !== null &&
		typeof (value as { then?: unknown }).then === 'function'
	);
}

/** `logger` (default: `silentLogger`) behind a guard, for a client to call in the middle of a
 *  read: a method that throws, an `async` one whose promise rejects, a missing method and a
 *  getter that throws all end in nothing. Such a failure has nowhere to be reported, and a log
 *  line must never decide whether a read succeeds or leave an unhandled rejection behind. */
export function safeLogger(logger?: Logger): Logger {
	if (logger === undefined || logger === silentLogger) return silentLogger;
	function call(method: 'debug' | 'warn', message: string, context?: Record<string, unknown>): void {
		try {
			const returned: unknown = logger?.[method](message, context);
			if (isThenable(returned)) returned.then(undefined, noop);
		} catch {
			// Dropped: see above.
		}
	}
	return {
		debug: (message, context) => {
			call('debug', message, context);
		},
		warn: (message, context) => {
			call('warn', message, context);
		},
	};
}
