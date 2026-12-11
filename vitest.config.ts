import { defineConfig } from 'vitest/config';

/** Files that measure wall-clock time: real-timer spacing and the regex time bounds. */
const TIMED = ['test/**/*.real.test.ts', 'test/**/redos.test.ts'];

export default defineConfig({
	test: {
		environment: 'node',
		// Child processes, not worker threads: the time-zone tests move `TZ` with `vi.stubEnv`, which
		// a worker thread does not see.
		pool: 'forks',
		restoreMocks: true,
		unstubGlobals: true,
		passWithNoTests: false,
		setupFiles: ['test/setup.ts'],
		projects: [
			{
				extends: true,
				test: { name: 'unit', include: ['test/**/*.test.ts'], exclude: TIMED },
			},
			{
				// After every other file, one file at a time, so a measured span does not share the
				// cores with the CPU-heavy files. A retry absorbs a runner descheduled mid-measure; the
				// figures under test are never widened for it.
				extends: true,
				test: {
					name: 'timed',
					include: TIMED,
					fileParallelism: false,
					retry: 2,
					setupFiles: ['test/timed.setup.ts'],
					sequence: { groupOrder: 1 },
				},
			},
		],
	},
});
