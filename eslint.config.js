import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
	// The consumer fixture imports the built package and is compiled against it, strict, by
	// `scripts/typecheck-dist.mjs`; outside the TypeScript project it has no types to lint with.
	{ ignores: ['dist/', 'coverage/', 'node_modules/', '**/*.d.ts', 'scripts/fixtures/'] },
	eslint.configs.recommended,
	...tseslint.configs.recommendedTypeChecked,
	{
		linterOptions: { reportUnusedDisableDirectives: 'error' },
		languageOptions: {
			parserOptions: {
				projectService: { allowDefaultProject: ['eslint.config.js'] },
				tsconfigRootDir: import.meta.dirname,
			},
		},
		rules: {
			eqeqeq: ['error', 'always'],
			'no-console': 'error',
			'func-style': ['error', 'declaration'],
			'@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
			'@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', caughtErrors: 'none' }],
			// A cache or a limiter hands callers the error it was given, whatever its type.
			'@typescript-eslint/prefer-promise-reject-errors': ['error', { allowThrowingUnknown: true }],
			'no-restricted-syntax': [
				'error',
				{ selector: 'ExportDefaultDeclaration', message: 'Named exports only.' },
				{
					selector: "MemberExpression[object.name='process'][property.name='env']",
					message:
						'Configuration is passed in explicitly; the library never reads the environment.',
				},
			],
		},
	},
	{
		// The library runs on Node, React Native and in browsers: nothing Node-only in `src/`.
		files: ['src/**/*.ts'],
		rules: {
			// From the strict preset, the two rules that find defects in client code; the preset's
			// other rules mostly flag the deliberate run-time checks of input the types already rule out.
			'@typescript-eslint/switch-exhaustiveness-check': 'error',
			'@typescript-eslint/no-non-null-assertion': 'error',
			'no-restricted-globals': [
				'error',
				'process',
				'Buffer',
				'__dirname',
				'__filename',
				'require',
				'window',
				'document',
				'global',
				'navigator',
				'location',
				'localStorage',
				'sessionStorage',
			],
			'no-restricted-imports': [
				'error',
				{ patterns: [{ group: ['node:*'], message: 'No Node-only module in library code.' }] },
			],
		},
	},
	{
		// The build and test tools read their configuration from a default export.
		files: ['*.config.ts', '*.config.js'],
		rules: { 'no-restricted-syntax': 'off' },
	},
	{
		// The examples and the build scripts are plain Node ESM scripts outside the TypeScript
		// project: the JavaScript rules only, no type information, and the scripts may print.
		files: ['examples/**/*.mjs', 'scripts/**/*.mjs'],
		extends: [tseslint.configs.disableTypeChecked],
		languageOptions: { globals: { console: 'readonly', process: 'readonly' } },
		rules: { 'no-console': 'off' },
	},
	{
		// The build scripts read npm's own variables (`npm_execpath`).
		files: ['scripts/**/*.mjs'],
		rules: {
			'no-restricted-syntax': [
				'error',
				{ selector: 'ExportDefaultDeclaration', message: 'Named exports only.' },
			],
		},
	},
	{
		files: ['test/**/*.ts'],
		rules: {
			'@typescript-eslint/unbound-method': 'off',
			'@typescript-eslint/require-await': 'off',
			'func-style': 'off',
		},
	},
);
