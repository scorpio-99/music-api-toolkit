/** Where the library reports what it does not throw: an unexpected status it recovered
 *  from, a throttle it backed off from, a fallback it took. `console` satisfies it. */
export interface Logger {
	debug(message: string, context?: Record<string, unknown>): void;
	warn(message: string, context?: Record<string, unknown>): void;
}

function noop(): void {}

/** The default: says nothing. */
export const silentLogger: Logger = Object.freeze({ debug: noop, warn: noop });
