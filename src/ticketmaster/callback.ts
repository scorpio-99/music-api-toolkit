import { callSafely, errorMessage } from '../core/internal';
import type { Logger } from '../core/internal';

/**
 * Calls a callback of the caller (`onStale`, `onQuota`, `onRateLimit`). It never fails the
 * read: a synchronous throw and the rejection of a returned promise both end as one `warn`
 * line. `logger` must be a guarded one (core's `safeLogger`).
 */
export function notifyCaller<T>(
	logger: Logger,
	name: string,
	callback: ((value: T) => unknown) | undefined,
	value: T,
): void {
	if (callback === undefined) return;
	callSafely(
		() => callback(value),
		(error) => {
			logger.warn(`ticketmaster: the \`${name}\` callback threw`, { error: errorMessage(error) });
		},
	);
}
