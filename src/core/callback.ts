function isThenable(
	value: unknown,
): value is { then(resolved: undefined, rejected: (error: unknown) => void): unknown } {
	return (
		(typeof value === 'object' || typeof value === 'function') &&
		value !== null &&
		typeof (value as { then?: unknown }).then === 'function'
	);
}

/**
 * Calls a function the caller handed in (a logger method, `onStale`, `onQuota`, …) where its
 * failure must not decide anything: what it throws, and what a promise it returns rejects with,
 * goes to `onFailure` (default: dropped), never to the read that called it, and never ends as
 * an unhandled rejection. `onFailure` is guarded the same way.
 */
export function callSafely(call: () => unknown, onFailure?: (error: unknown) => unknown): void {
	function report(error: unknown): void {
		if (onFailure === undefined) return;
		try {
			const returned = onFailure(error);
			if (isThenable(returned)) returned.then(undefined, () => undefined);
		} catch {
			// The report of a failure has nowhere left to go.
		}
	}
	try {
		const returned = call();
		if (isThenable(returned)) returned.then(undefined, report);
	} catch (error) {
		report(error);
	}
}
