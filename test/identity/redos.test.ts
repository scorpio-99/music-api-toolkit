import { describe, expect, it } from 'vitest';
import { hostOfError } from '../../src/identity/context';
import { createIdentityBridge } from '../../src/identity/index';
import type { WikidataClient } from '../../src/wikidata/index';
import { createWorld } from './fixtures';

/**
 * Every pattern of the bridge that reads outside input, on 100 kB built to make a backtracking
 * pattern retry each position. A linear pattern takes a few milliseconds on these; the bound is
 * loose so a slow CI machine does not fail it.
 */
const N = 100_000;
const BOUND_MS = 1_000;

function run(text: string): string {
	return text.repeat(Math.ceil(N / text.length)).slice(0, N);
}

function timed(task: () => unknown): number {
	const started = performance.now();
	try {
		task();
	} catch {
		// A refusal is a fine answer; only the time counts.
	}
	return performance.now() - started;
}

const ADVERSARIAL: readonly string[] = [
	run('a'),
	run('a-'),
	`${run('a-')}!`,
	`${run('a0')}-`,
	run('-a'),
	run('1'),
	`${run('1')}a`,
	run('http://'),
	`https://${run('a')}`,
	`https://${run('/')}`,
	`http://${run('a.')}?`,
];

const wikidata = { findEntityByExternalId: async () => null } as unknown as WikidataClient;

describe('identity patterns on adversarial input', () => {
	it.each([
		['the edition list', (text: string) => createIdentityBridge({ wikidata, languages: [text] })],
		[
			'the storefront list',
			(text: string) => createIdentityBridge({ wikidata, appleStorefronts: [text] }),
		],
		['the host of a failure', (text: string) => hostOfError({ url: text })],
	] as const)('%s stays linear', (_name, task) => {
		let worst = 0;
		for (const input of ADVERSARIAL)
			worst = Math.max(
				worst,
				timed(() => task(input)),
			);
		expect(worst).toBeLessThan(BOUND_MS);
	});

	it('an Apple id stays linear', async () => {
		const world = createWorld({});
		for (const input of ADVERSARIAL) {
			const started = performance.now();
			await world.bridge.resolveArtistLinks(input).catch(() => null);
			expect(performance.now() - started).toBeLessThan(BOUND_MS);
		}
	});
});
