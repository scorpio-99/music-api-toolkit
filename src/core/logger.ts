import { callSafely } from './callback';

/** Where the library reports what it does not throw: an unexpected status it recovered
 *  from, a throttle it backed off from, a fallback it took. `console` satisfies it. Messages
 *  carry no secret; `context` holds small JSON-friendly values. */
export interface Logger {
	/** Routine detail: a stored answer used, an answer not stored, a request skipped. */
	debug(message: string, context?: Record<string, unknown>): void;
	/** Something the caller may want to act on: a throttle pause, a fallback taken, an answer
	 *  of an unexpected shape that was dropped. */
	warn(message: string, context?: Record<string, unknown>): void;
}

function noop(): void {}

/** The default: says nothing. */
export const silentLogger: Logger = Object.freeze({ debug: noop, warn: noop });

/** `logger` (default: `silentLogger`) behind a guard, for a client to call in the middle of a
 *  read: a method that throws, an `async` one whose promise rejects, a missing method and a
 *  getter that throws all end in nothing. Such a failure has nowhere to be reported, and a log
 *  line must never decide whether a read succeeds or leave an unhandled rejection behind. */
export function safeLogger(logger?: Logger): Logger {
	if (logger === undefined || logger === silentLogger) return silentLogger;
	const target = logger;
	return {
		debug: (message, context) => {
			callSafely(() => target.debug(message, context));
		},
		warn: (message, context) => {
			callSafely(() => target.warn(message, context));
		},
	};
}
