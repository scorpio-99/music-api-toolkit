/** For what a user callback returned: when it is a promise, its rejection is taken here, so a
 *  failing `async` observer (`onUnauthorized`, a logger method) never becomes an unhandled
 *  rejection. The outcome is not waited for. */
export function ignoreRejection(returned: unknown): void {
	try {
		const then = (returned as { then?: unknown } | null | undefined)?.then;
		if (typeof then === 'function') {
			(then as (onFulfilled: undefined, onRejected: () => void) => unknown).call(
				returned,
				undefined,
				() => {},
			);
		}
	} catch {
		// A thenable whose `then` getter or call throws is the same failure in another shape.
	}
}
