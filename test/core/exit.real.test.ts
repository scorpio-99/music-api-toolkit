import { describe, expect, it } from 'vitest';
import { createQueueTicket, type FetchLike } from '../../src/core/index';
import { createMusicBrainzClient } from '../../src/musicbrainz/index';
import { createWikidataClient } from '../../src/wikidata/index';
import { createWikimediaClient } from '../../src/wikimedia/index';
import { fakeResponse } from './helpers';

const USER_AGENT = 'example-app/1.0 (https://example.org/contact)';

/** Timers and immediates the event loop is waiting on: what keeps a Node process alive. */
function pendingTimers(): number {
	return process.getActiveResourcesInfo().filter((name) => name === 'Timeout' || name === 'Immediate')
		.length;
}

const answer: FetchLike = async (url) => {
	if (url.includes('musicbrainz.org')) {
		return fakeResponse({ body: { id: '00000000-0000-4000-8000-00000000000a', relations: [] } });
	}
	if (url.includes('wbgetentities')) {
		return fakeResponse({
			body: { entities: { Q9000001: { id: 'Q9000001', missing: '' } }, success: 1 },
		});
	}
	return fakeResponse({ body: { batchcomplete: '' } });
};

describe('process exit on real timers', () => {
	it('every client leaves nothing that keeps the process alive once its work is done', async () => {
		const before = pendingTimers();
		const wikimedia = createWikimediaClient({ userAgent: USER_AGENT, fetch: answer, maxQueueMs: 30_000 });
		const wikidata = createWikidataClient({ wikimedia });
		const musicbrainz = createMusicBrainzClient({
			userAgent: USER_AGENT,
			fetch: answer,
			minIntervalMs: 1_000,
			maxQueueMs: 30_000,
		});
		const ticket = createQueueTicket();
		await Promise.all([
			wikimedia.getJson('https://en.wikipedia.org/api/rest_v1/page/summary/A', { ticket }),
			wikimedia.getJson('https://en.wikipedia.org/api/rest_v1/page/summary/B', { ticket }),
			wikidata.findEntityByExternalId('P2850', '1000000001', { ticket }),
			wikidata.getSitelinks(['Q9000001'], { languages: ['en'], ticket }),
			musicbrainz.getArtistUrlRelations('00000000-0000-4000-8000-00000000000a', { ticket }),
			musicbrainz.getArtistUrlRelations('00000000-0000-4000-8000-00000000000b', { ticket }),
		]);
		// The last request's spacing is a pause on the next turn, not a timer: nothing is armed
		// once nobody waits.
		expect(pendingTimers()).toBeLessThanOrEqual(before);
	});
});
