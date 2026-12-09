import { defineConfig } from 'tsup';

export default defineConfig({
	entry: {
		index: 'src/index.ts',
		core: 'src/core/index.ts',
		wikimedia: 'src/wikimedia/index.ts',
		wikidata: 'src/wikidata/index.ts',
		wikipedia: 'src/wikipedia/index.ts',
		musicbrainz: 'src/musicbrainz/index.ts',
		identity: 'src/identity/index.ts',
		'apple-music': 'src/apple-music/index.ts',
		ticketmaster: 'src/ticketmaster/index.ts',
	},
	format: ['esm', 'cjs'],
	target: 'es2022',
	platform: 'neutral',
	// The declaration build sets `baseUrl` itself, which TypeScript 6 reports as deprecated.
	dts: { compilerOptions: { ignoreDeprecations: '6.0' } },
	// No source maps: `src/` is not in the package, so a map would point at files that do not ship.
	sourcemap: false,
	clean: true,
	treeshake: true,
	// Shared chunks in BOTH formats: with a private copy of core in every entry, an error thrown
	// by one subpath would fail `instanceof` against the class imported from another.
	splitting: true,
});
