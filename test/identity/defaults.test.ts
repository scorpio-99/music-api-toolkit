import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	IDENTITY_DEFAULT_APPLE_STOREFRONTS,
	IDENTITY_DEFAULT_HOME_WIKI_BY_COUNTRY,
} from '../../src/identity/index';
import { APPLE_ID, BY_NAME, DAY_MS, HOUR_MS, bridgedRoutes, createWorld, matchable } from './fixtures';

afterEach(() => {
	vi.useRealTimers();
});

describe('default lifetimes', () => {
	// An entry answers while it is younger than its lifetime.
	it('keeps a resolved artist for 7 days', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const world = createWorld(bridgedRoutes());
		await world.bridge.resolveArtistLinks(APPLE_ID);
		vi.setSystemTime(Date.now() + 7 * DAY_MS - 1);
		await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(world.writtenKeys('identity:links:')).toHaveLength(1);
		vi.setSystemTime(Date.now() + 1);
		await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(world.writtenKeys('identity:links:')).toHaveLength(2);
	});

	it('keeps a name verdict for 24 hours', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const world = createWorld(matchable(), { bridge: { ttl: { linksMs: 30 * DAY_MS } } });
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME)).resolves.toMatchObject({
			links: { matchedBy: 'name' },
		});
		vi.setSystemTime(Date.now() + 24 * HOUR_MS - 1);
		await world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME);
		expect(world.writtenKeys('identity:name:')).toHaveLength(1);
		vi.setSystemTime(Date.now() + 1);
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, BY_NAME)).resolves.toMatchObject({
			links: { matchedBy: 'name' },
		});
		expect(world.writtenKeys('identity:name:')).toHaveLength(2);
		// The identifier answer is the stored "none" throughout.
		expect(world.writtenKeys('identity:links:')).toHaveLength(1);
	});
});

describe('default tables', () => {
	it('asks MusicBrainz for these 17 storefront forms, in this order', () => {
		expect(IDENTITY_DEFAULT_APPLE_STOREFRONTS).toEqual([
			'us',
			'gb',
			'ie',
			'de',
			'fr',
			'se',
			'nl',
			'es',
			'it',
			'at',
			'ch',
			'jp',
			'au',
			'ca',
			'br',
			'pl',
			'dk',
		]);
	});

	it('names the home edition of these 36 countries', () => {
		expect(IDENTITY_DEFAULT_HOME_WIKI_BY_COUNTRY).toEqual({
			Q17: 'ja',
			Q884: 'ko',
			Q29: 'es',
			Q96: 'es',
			Q1183: 'es',
			Q414: 'es',
			Q739: 'es',
			Q298: 'es',
			Q419: 'es',
			Q717: 'es',
			Q241: 'es',
			Q142: 'fr',
			Q155: 'pt',
			Q45: 'pt',
			Q38: 'it',
			Q34: 'sv',
			Q55: 'nl',
			Q36: 'pl',
			Q20: 'no',
			Q35: 'da',
			Q33: 'fi',
			Q159: 'ru',
			Q212: 'uk',
			Q213: 'cs',
			Q41: 'el',
			Q43: 'tr',
			Q148: 'zh',
			Q865: 'zh',
			Q183: 'de',
			Q40: 'de',
			Q30: 'en',
			Q145: 'en',
			Q27: 'en',
			Q16: 'en',
			Q408: 'en',
			Q664: 'en',
		});
	});
});
