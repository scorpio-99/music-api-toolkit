import { beforeAll } from 'vitest';

// The first timers and clock reads of a fresh process run cold (lazy compilation, timer-list
// set-up); a span measured across them comes out short or long by a few milliseconds, which is the
// whole margin some of these tests assert. One warm-up round before the file's first test.

beforeAll(async () => {
	for (let round = 0; round < 5; round += 1) {
		const start = performance.now();
		await new Promise<void>((resolve) => setTimeout(resolve, 5));
		if (performance.now() - start < 0) throw new Error('the monotonic clock ran backwards');
	}
});
