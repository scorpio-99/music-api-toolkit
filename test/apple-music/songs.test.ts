import { describe, expect, it } from 'vitest';
import { ARTWORK, fakeFetch, page, song, testClient, withoutType } from './fixtures';

describe('apple-music songs', () => {
	it('keeps the performers of include=artists in credit order', async () => {
		// One band whose name contains a comma, and one collaboration of two artists.
		const band = {
			...song({ id: '1', artistName: 'Test Band, Strings & Co' }),
			relationships: {
				artists: {
					data: [
						{
							id: '501',
							type: 'artists',
							attributes: { name: 'Test Band, Strings & Co', artwork: ARTWORK },
						},
					],
				},
			},
		};
		const collaboration = {
			...song({ id: '2', artistName: 'Test Artist B & Test Artist A' }),
			relationships: {
				artists: {
					data: [
						{ id: '602', type: 'artists', attributes: { name: 'Test Artist B' } },
						{ id: '601', type: 'artists', attributes: { name: 'Test Artist A' } },
					],
				},
			},
		};
		const fake = fakeFetch([{ body: page([band, collaboration]) }]);
		const result = await testClient(fake.fetch).getSongs(['2', '1'], { include: ['artists'] });
		expect(fake.paths()).toEqual(['/us/songs?ids=1,2&include=artists']);
		expect(result[0]?.relationships?.artists?.data.map((entry) => entry.id)).toEqual(['602', '601']);
		expect(result[1]?.relationships?.artists?.data).toHaveLength(1);
	});

	it('passes include and extend on the single route and stamps the type', async () => {
		const untyped = withoutType(song({ audioVariants: ['lossless', 'dolby-atmos'] }));
		const fake = fakeFetch([{ body: page([untyped]) }]);
		const result = await testClient(fake.fetch).getSong(1001, {
			extend: ['audioVariants'],
			include: ['albums'],
		});
		expect(fake.paths()).toEqual(['/us/songs/1001?extend=audioVariants&include=albums']);
		expect(result?.type).toBe('songs');
		expect(result?.attributes.audioVariants).toEqual(['lossless', 'dolby-atmos']);
	});

	it('answers null for an unknown song and drops a malformed entry from a batch', async () => {
		const fake = fakeFetch([{ status: 404 }, { body: page([song({ id: '1' }), { id: '2' }]) }]);
		const client = testClient(fake.fetch);
		await expect(client.getSong('404404')).resolves.toBeNull();
		expect((await client.getSongs(['1', '2'])).map((entry) => entry.id)).toEqual(['1']);
	});
});
