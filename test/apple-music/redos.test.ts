import { describe, expect, it } from 'vitest';
import {
	appleMusicAlbumIdFromSongUrl,
	appleMusicArtworkUrl,
	appleMusicEditorialText,
	decodeAppleMusicDeveloperToken,
	parseAppleMusicReleaseDate,
	signAppleMusicDeveloperToken,
} from '../../src/apple-music/index';
import { parseCatalogHref, withoutOwnOrigin } from '../../src/apple-music/href';
import { assertLanguage, assertStorefront, idText } from '../../src/apple-music/validate';
import type { FetchLike } from '../../src/core/index';
import { fakeResponse } from '../core/helpers';
import { album, errorBody, page, testClient } from './fixtures';

/**
 * Every pattern of the module that reads outside input, on 100 kB built to make a backtracking
 * pattern retry each position (core's harness, test/core/redos.test.ts). A linear pattern takes
 * a few milliseconds; the `/=+$/` the token decoder used took 18 s on the `=` run below.
 */
const N = 100_000;
const BOUND_MS = 1_000;

const ADVERSARIAL: readonly string[] = [
	'='.repeat(N),
	`${'='.repeat(N)}x.e30.sig`,
	`x.${'='.repeat(N)}x.sig`,
	`${'a'.repeat(N)}=x`,
	'<'.repeat(N),
	'<a'.repeat(N / 2),
	'<a '.repeat(N / 3),
	'<br '.repeat(N / 4),
	`<br${' '.repeat(N)}`,
	`</p${' '.repeat(N)}`,
	'<!--'.repeat(N / 4),
	'&'.repeat(N),
	`${' '.repeat(N)}x`,
	'\n'.repeat(N),
	' \n'.repeat(N / 2),
	'/album/'.repeat(N / 7),
	`/album/${'a'.repeat(N)}!`,
	`/album/${'a.'.repeat(N / 2)}!`,
	'/album/a/'.repeat(N / 9),
	`/v1/catalog/${'a'.repeat(N)}`,
	'/v1/'.repeat(N / 4),
	`/${'%2e'.repeat(N / 3)}`,
	`${'a'.repeat(N)}:`,
	`${'a+'.repeat(N / 2)}!`,
	'?'.repeat(N),
	'&='.repeat(N / 2),
	'-----BEGIN PRIVATE KEY-----'.repeat(N / 27),
	`-----BEGIN PRIVATE KEY-----${'A'.repeat(N)}`,
	`-----BEGIN PRIVATE KEY-----${'='.repeat(N)}x-----END PRIVATE KEY-----`,
	'\\n'.repeat(N / 2),
	`en${'-aaaaaaaaa'.repeat(N / 10)}`,
	`en${'-a'.repeat(N / 2)}!`,
	`${'1'.repeat(N)}-`,
	'{w}'.repeat(N / 3),
];

function worstOf(run: (text: string) => unknown): number {
	let worst = 0;
	for (const input of ADVERSARIAL) {
		const started = performance.now();
		try {
			run(input);
		} catch {
			// A refusal is a fine answer; only the time counts.
		}
		worst = Math.max(worst, performance.now() - started);
	}
	return worst;
}

async function worstOfAsync(run: (text: string) => Promise<unknown>): Promise<number> {
	let worst = 0;
	for (const input of ADVERSARIAL) {
		const started = performance.now();
		await run(input).catch(() => undefined);
		worst = Math.max(worst, performance.now() - started);
	}
	return worst;
}

const BASE_URL = 'https://api.music.apple.com';

describe('apple-music patterns on adversarial input', () => {
	it.each([
		['decodeAppleMusicDeveloperToken', (text: string) => decodeAppleMusicDeveloperToken(text)],
		['appleMusicEditorialText', (text: string) => appleMusicEditorialText(text)],
		['appleMusicAlbumIdFromSongUrl', (text: string) => appleMusicAlbumIdFromSongUrl(text)],
		[
			'appleMusicAlbumIdFromSongUrl on a song page',
			(text: string) => appleMusicAlbumIdFromSongUrl(`https://music.example.test/us/album/${text}`),
		],
		['parseAppleMusicReleaseDate', (text: string) => parseAppleMusicReleaseDate(text)],
		[
			'appleMusicArtworkUrl',
			(text: string) => [
				appleMusicArtworkUrl(text, 100),
				appleMusicArtworkUrl(text, { width: 100, crop: text }),
			],
		],
		['parseCatalogHref', (text: string) => parseCatalogHref(text, 'us')],
		[
			'parseCatalogHref of a catalog href',
			(text: string) => parseCatalogHref(`/v1/catalog/us/${text}`, 'us'),
		],
		['parseCatalogHref with a query', (text: string) => parseCatalogHref(`/albums?${text}`, 'us')],
		['withoutOwnOrigin', (text: string) => withoutOwnOrigin(text, BASE_URL)],
		[
			'withoutOwnOrigin of an absolute URL',
			(text: string) => withoutOwnOrigin(`${BASE_URL}${text}`, BASE_URL),
		],
		['assertLanguage', (text: string) => assertLanguage(text)],
		['assertStorefront', (text: string) => assertStorefront(text)],
		['idText', (text: string) => idText(text)],
	] as const)('%s stays linear', (_name, run) => {
		expect(worstOf(run)).toBeLessThan(BOUND_MS);
	});

	it('the key armour and its base64 stay linear', async () => {
		const worst = await worstOfAsync((text) =>
			signAppleMusicDeveloperToken({
				teamId: 'TEAMID0001',
				keyId: 'KEYID00001',
				privateKeyPem: text,
				expiresInMs: 60_000,
			}),
		);
		expect(worst).toBeLessThan(BOUND_MS);
	});

	it('a `next` href, a query and an error body of the server stay linear', async () => {
		let served = '';
		const fetch: FetchLike = async (url) => {
			if (url.includes('/albums?')) {
				return fakeResponse({ status: 400, body: errorBody(served, served, served, '400') });
			}
			if (url.includes('offset=0')) return fakeResponse({ body: page([album()], served) });
			return fakeResponse({ body: page([album({ id: '2' })]) });
		};
		const client = testClient(fetch, { retry: { attempts: 1 }, stallBreaker: false });
		const worst = await worstOfAsync(async (text) => {
			served = text;
			await client.getArtistAlbums('1', { maxPages: 2, offset: 0, refresh: true });
			await client.request('/albums', { query: { ids: text } });
		});
		expect(worst).toBeLessThan(BOUND_MS);
	});

	it('still strips padding and reads the armour as before', async () => {
		const token = `${Buffer.from('{"alg":"ES256"}').toString('base64url')}.${Buffer.from('{"exp":12}').toString('base64')}.sig`;
		expect(decodeAppleMusicDeveloperToken(token)).toMatchObject({ expiresAtMs: 12_000 });
		await expect(
			signAppleMusicDeveloperToken({
				teamId: 'TEAMID0001',
				keyId: 'KEYID00001',
				privateKeyPem: '-----BEGIN PRIVATE KEY-----\n-----END PRIVATE KEY-----',
				expiresInMs: 60_000,
			}),
		).rejects.toThrow('does not contain valid base64');
		await expect(
			signAppleMusicDeveloperToken({
				teamId: 'TEAMID0001',
				keyId: 'KEYID00001',
				privateKeyPem: '-----END PRIVATE KEY-----\n-----BEGIN PRIVATE KEY-----\nAAAA',
				expiresInMs: 60_000,
			}),
		).rejects.toThrow('has no PKCS#8 armour');
	});
});
