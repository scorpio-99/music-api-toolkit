import type { Logger } from '../core/internal';

/** A thrown or rejected value as log text. Never throws: the value is the caller's, and its
 *  `message` getter or `toString` may throw in turn. */
function describe(error: unknown): string {
	try {
		return error instanceof Error ? error.message : String(error);
	} catch {
		return 'a value that cannot be printed';
	}
}

/** Runs `run` and swallows what it throws AND what a promise it returns rejects with; `report`
 *  gets the text of either. A promise nobody holds would otherwise end as an unhandled
 *  rejection, which terminates a Node process by default. */
function guarded(run: () => unknown, report: (text: string) => void): void {
	try {
		const returned = run();
		if (returned !== null && typeof returned === 'object' && 'then' in returned) {
			const then = (returned as { then?: unknown }).then;
			if (typeof then === 'function') {
				(
					then as (
						this: unknown,
						resolved: undefined,
						rejected: (error: unknown) => void,
					) => unknown
				).call(returned, undefined, (error: unknown) => {
					report(describe(error));
				});
			}
		}
	} catch (error) {
		report(describe(error));
	}
}

/** The caller's logger behind a guard: a logger that throws, or an `async` one that rejects,
 *  never fails the read it was called from. Such a failure has nowhere to be reported and is
 *  dropped. */
export function guardLogger(logger: Logger): Logger {
	function drop(): void {}
	return {
		debug: (message, context) => {
			guarded(() => logger.debug(message, context), drop);
		},
		warn: (message, context) => {
			guarded(() => logger.warn(message, context), drop);
		},
	};
}

/**
 * Calls a callback of the caller (`onStale`, `onQuota`, `onRateLimit`). It never fails the
 * read: a synchronous throw and the rejection of a returned promise both end as one `warn`
 * line. `logger` must be a guarded one (`guardLogger`).
 */
export function notifyCaller<T>(
	logger: Logger,
	name: string,
	callback: ((value: T) => unknown) | undefined,
	value: T,
): void {
	if (callback === undefined) return;
	guarded(
		() => callback(value),
		(text) => {
			logger.warn(`ticketmaster: the \`${name}\` callback threw`, { error: text });
		},
	);
}
