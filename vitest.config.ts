import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: {
		include: ['test/**/*.test.ts'],
		environment: 'node',
		restoreMocks: true,
		unstubGlobals: true,
		passWithNoTests: false,
		coverage: {
			include: ['src/**/*.ts'],
			reporter: ['text', 'html'],
		},
	},
});
