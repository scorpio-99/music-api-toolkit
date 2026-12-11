import { describe, expect, it } from 'vitest';
import { fakeFetch, page, testClient } from './fixtures';

const DE = {
	id: 'de',
	attributes: {
		name: 'Testland',
		defaultLanguageTag: 'de-DE',
		supportedLanguageTags: ['de-DE', 'en-GB'],
		explicitContentPolicy: 'allowed',
	},
};
const US = {
	id: 'us',
	type: 'storefronts',
	attributes: { name: 'Otherland', defaultLanguageTag: 'en-US', supportedLanguageTags: ['en-US', 'es-MX'] },
};

describe('apple-music storefronts', () => {
	it('uses /v1/storefronts, outside /catalog/{storefront}', async () => {
		const fake = fakeFetch([
			{ match: /\/storefronts$/, body: page([DE, US]) },
			{ body: page([DE]), repeat: true },
		]);
		const client = testClient(fake.fetch, { storefront: 'de' });
		const one = await client.getStorefront();
		await client.getStorefront('us', { language: 'en-GB' });
		const all = await client.listStorefronts();
		expect(fake.calls.map((call) => call.url)).toEqual([
			'https://api.music.apple.com/v1/storefronts/de',
			'https://api.music.apple.com/v1/storefronts/us?l=en-GB',
			'https://api.music.apple.com/v1/storefronts',
		]);
		expect(one).toEqual({ ...DE, type: 'storefronts' });
		expect(one?.attributes.supportedLanguageTags).toContain('en-GB');
		expect(all.map((entry) => entry.id)).toEqual(['de', 'us']);
	});

	it('answers null for a region without a catalog and rejects a malformed id', async () => {
		const fake = fakeFetch([{ status: 404 }]);
		const client = testClient(fake.fetch);
		await expect(client.getStorefront('zz')).resolves.toBeNull();
		await expect(client.getStorefront('../x')).rejects.toBeInstanceOf(TypeError);
		expect(fake.calls).toHaveLength(1);
	});

	it('returns an empty list but does not store it', async () => {
		const fake = fakeFetch([{ body: page([]) }, { body: page([DE, US]) }]);
		const client = testClient(fake.fetch);
		await expect(client.listStorefronts()).resolves.toEqual([]);
		await expect(client.listStorefronts()).resolves.toHaveLength(2);
		expect(fake.calls).toHaveLength(2);
	});

	it('caches the list independently of the storefront of the call', async () => {
		const fake = fakeFetch([{ body: page([DE, US]), repeat: true }]);
		const client = testClient(fake.fetch);
		await client.listStorefronts();
		await client.listStorefronts({ storefront: 'de' } as never);
		expect(fake.calls).toHaveLength(1);
	});
});
