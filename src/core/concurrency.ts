/** `task` over `items` with at most `limit` running at once; results in input order. The
 *  first rejection rejects the whole call (wrap the task to fail open); the other workers then
 *  finish the item they hold and take no further one. A `limit` below one runs one at a time.
 *  Bounds promise pressure, not request rate: the rate belongs to a limiter at the request. */
export async function mapWithConcurrency<T, R>(
	items: readonly T[],
	limit: number,
	task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	let failed = false;

	async function worker(): Promise<void> {
		while (!failed && next < items.length) {
			const index = next++;
			try {
				results[index] = await task(items[index] as T, index);
			} catch (error) {
				failed = true;
				throw error;
			}
		}
	}

	const workers = Math.min(items.length, Math.max(1, Math.floor(limit) || 1));
	await Promise.all(Array.from({ length: workers }, () => worker()));
	return results;
}
