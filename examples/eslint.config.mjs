// The examples are plain Node ESM scripts outside the TypeScript project. ESLint reads the
// configuration file nearest to a linted file, so this one applies to this directory: the
// JavaScript rules only, and the scripts may print.
import eslint from '@eslint/js';

export default [
	eslint.configs.recommended,
	{
		languageOptions: {
			ecmaVersion: 2022,
			sourceType: 'module',
			globals: { console: 'readonly', process: 'readonly' },
		},
	},
];
