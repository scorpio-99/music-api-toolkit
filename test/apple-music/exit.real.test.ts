import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterAll, describe, expect, it } from 'vitest';
import { createAppleMusicClient } from '../../src/apple-music/index';
import { createQueueTicket, type FetchLike } from '../../src/core/index';
import { fakeResponse } from '../core/helpers';

/** Timers and immediates the event loop is waiting on: what keeps a Node process alive. */
function pendingTimers(): number {
	return process.getActiveResourcesInfo().filter((name) => name === 'Timeout' || name === 'Immediate')
		.length;
}

/** Answers like the catalog, with a throttle answer on the paths that ask for one. */
const answer: FetchLike = async (url) => {
	if (url.includes('/albums/429')) {
		return fakeResponse({ status: 429, headers: { 'Retry-After': '300' }, body: { errors: [] } });
	}
	if (url.includes('/albums/500')) return fakeResponse({ status: 500, body: { errors: [] } });
	if (url.includes('/hang/')) return new Promise(() => undefined);
	const id = /\/(\d+)(?:\?|$)/.exec(url)?.[1] ?? '1';
	return fakeResponse({ body: { data: [{ id, type: 'albums', attributes: { name: 'Album' } }] } });
};

const scratch = mkdtempSync(join(tmpdir(), 'apple-music-exit-'));

afterAll(() => {
	rmSync(scratch, { recursive: true, force: true });
});

describe('apple-music: process exit on real timers', () => {
	it('leaves nothing that keeps the process alive once its work is done', async () => {
		const before = pendingTimers();
		const client = createAppleMusicClient({
			token: 'token-static',
			fetch: answer,
			concurrency: 2,
			timeoutMs: 200,
			maxQueueMs: 30_000,
			retry: { baseDelayMs: 20, jitterMs: 0, attempts: 2 },
		});
		const ticket = createQueueTicket();
		const outcomes = await Promise.allSettled([
			client.getAlbum('1', { ticket }),
			client.getAlbum('2', { ticket }),
			client.getAlbums(['3', '4'], { chunkSize: 1 }),
			client.getAlbum('500'),
			client.request('/hang/1'),
		]);
		expect(outcomes.map((outcome) => outcome.status)).toEqual([
			'fulfilled',
			'fulfilled',
			'fulfilled',
			'rejected',
			'rejected',
		]);
		// A five-minute pause after a 429: refused requests leave no timer behind.
		await expect(client.getAlbum('429')).rejects.toMatchObject({ status: 429 });
		const refused = (await client.getAlbum('6').catch((error: unknown) => error)) as { status: number };
		expect(refused.status).toBe(429);
		expect(pendingTimers()).toBeLessThanOrEqual(before);
	});

	it('lets a script that used the client exit right after its last answer', async () => {
		const bundle = join(scratch, 'apple-music.mjs');
		await build({
			entryPoints: [join(__dirname, '../../src/apple-music/index.ts')],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			outfile: bundle,
			logLevel: 'silent',
		});
		const script = join(scratch, 'script.mjs');
		writeFileSync(
			script,
			`import { createAppleMusicClient } from './apple-music.mjs';
const answer = async (url) => {
	const json = (status, body, headers = {}) => ({
		ok: status < 300, status,
		headers: { get: (name) => headers[name.toLowerCase()] ?? null },
		json: async () => body, text: async () => JSON.stringify(body),
	});
	if (url.includes('/albums/429')) return json(429, { errors: [] }, { 'retry-after': '1' });
	if (url.includes('/albums/1000')) return json(429, { errors: [] }, { 'retry-after': '300' });
	if (url.includes('/hang/')) return new Promise(() => {});
	return json(200, { data: [{ id: '1', type: 'albums', attributes: { name: 'Album' } }] });
};
const client = createAppleMusicClient({ token: 'token-static', fetch: answer, timeoutMs: 300, maxQueueMs: 60000, retry: { attempts: 2 } });
await Promise.allSettled([
	client.getAlbum('1'),
	client.getAlbums(['2', '3', '4'], { chunkSize: 1 }),
	client.getAlbum('429', { cache: false }),
	client.request('/hang/1'),
]);
await client.getAlbum('1000').catch(() => {});
const done = performance.now();
process.on('exit', () => { process.stdout.write(String(Math.round(performance.now() - done))); });
`,
		);
		const run = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 20_000 });
		expect(run.status).toBe(0);
		// The time from the last answer to the end of the process: no pause, back-off, queue
		// bound or breaker keeps it alive.
		expect(run.stdout).toMatch(/^\d+$/);
		expect(Number(run.stdout)).toBeLessThan(200);
	}, 20_000);
});
