import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TicketmasterRawEvent } from '../../src/ticketmaster/index';
import { deferred } from '../core/helpers';
import { NOW, eventsBody, rawEvent, respond, settle, testClient, throttled } from './fixtures';
import type { Router } from './fixtures';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function withStatus(id: string, code: string): TicketmasterRawEvent {
	return rawEvent({ id, dates: { start: { localDate: '2027-03-05' }, status: { code } } });
}

/** A list of E1 (`onsale`); the single-event endpoint answers what `single` returns. */
function listThen(single: () => ReturnType<typeof respond>): Router {
	return ({ path }) =>
		path === '/events.json' ? respond(200, eventsBody([withStatus('E1', 'onsale')])) : single();
}

function ids(count: number): string[] {
	return Array.from({ length: count }, (_, index) => `A${String(index).padStart(2, '0')}`);
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('the session event index: age', () => {
	it('answers a detail read only inside the single-event TTL', async () => {
		const { client, calls } = testClient(listThen(() => respond(200, withStatus('E1', 'canceled'))));
		await settle(client.getEventsByVenue('V1'));

		vi.setSystemTime(NOW + 3 * HOUR - 1000);
		expect((await settle(client.getEvent('E1')))?.status).toBe('onsale');
		expect(calls).toHaveLength(1);

		vi.setSystemTime(NOW + 3 * HOUR);
		expect((await settle(client.getEvent('E1')))?.status).toBe('canceled');
		expect(calls.map((call) => call.path)).toEqual(['/events.json', '/events/E1.json']);
	});

	it('follows a configured single-event TTL, and answers nothing with 0', async () => {
		const short = testClient(
			listThen(() => respond(200, withStatus('E1', 'canceled'))),
			{ ttl: { eventMs: 60_000 } },
		);
		await settle(short.client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 59_000);
		expect((await settle(short.client.getEvent('E1')))?.status).toBe('onsale');
		vi.setSystemTime(NOW + 61_000);
		expect((await settle(short.client.getEvent('E1')))?.status).toBe('canceled');

		vi.setSystemTime(NOW);
		const off = testClient(
			listThen(() => respond(200, withStatus('E1', 'canceled'))),
			{ ttl: { eventMs: 0 } },
		);
		await settle(off.client.getEventsByVenue('V1'));
		expect((await settle(off.client.getEvent('E1')))?.status).toBe('canceled');
	});

	it('does not serve a 30-day-old list entry: the request is made', async () => {
		const { client, calls } = testClient(listThen(() => respond(200, withStatus('E1', 'canceled'))));
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 30 * DAY);
		expect((await settle(client.getEvent('E1')))?.status).toBe('canceled');
		expect(calls).toHaveLength(2);
	});
});

describe('the session event index: failures', () => {
	it('answers a failed read past the TTL while the entry is inside staleIfErrorMs', async () => {
		const { client } = testClient(
			listThen(() => respond(500, {})),
			{ transientRetries: 0 },
		);
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 23 * HOUR);
		expect((await settle(client.getEvent('E1')))?.status).toBe('onsale');
		vi.setSystemTime(NOW + 24 * HOUR + 60_000);
		await expect(settle(client.getEvent('E1'))).rejects.toMatchObject({ status: 500 });
	});

	it('answers a spent day quota inside the bound', async () => {
		const { client } = testClient(listThen(() => throttled('QuotaViolation')));
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 4 * HOUR);
		expect((await settle(client.getEvent('E1')))?.id).toBe('E1');
	});

	it('never answers after a 401 or 403, whatever the age of the entry', async () => {
		for (const status of [401, 403]) {
			for (const age of [4 * HOUR, 10 * DAY]) {
				vi.setSystemTime(NOW);
				const { client } = testClient(listThen(() => respond(status, {})));
				await settle(client.getEventsByVenue('V1'));
				vi.setSystemTime(NOW + age);
				await expect(settle(client.getEvent('E1'))).rejects.toMatchObject({ status });
				await expect(settle(client.getEvent('E1', { refresh: true }))).rejects.toMatchObject({
					status,
				});
			}
		}
	});

	it('never answers a failed refresh, also inside the TTL', async () => {
		for (const status of [401, 500]) {
			const { client, calls } = testClient(
				listThen(() => respond(status, {})),
				{ transientRetries: 0 },
			);
			await settle(client.getEventsByVenue('V1'));
			await expect(settle(client.getEvent('E1', { refresh: true }))).rejects.toMatchObject({ status });
			expect(calls.map((call) => call.path)).toEqual(['/events.json', '/events/E1.json']);
		}
	});

	it('never answers with staleIfErrorMs: 0', async () => {
		const { client } = testClient(
			listThen(() => respond(500, {})),
			{ transientRetries: 0, staleIfErrorMs: 0 },
		);
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 4 * HOUR);
		await expect(settle(client.getEvent('E1'))).rejects.toMatchObject({ status: 500 });
	});
});

describe('the session event index: fetch time', () => {
	it('keeps a fresher single fetch when a later list is partly served from the cache', async () => {
		let status = 'onsale';
		const { client, calls } = testClient(({ path, params }) => {
			if (path.startsWith('/events/')) return respond(200, withStatus('E1', status));
			const first = (params.get('attractionId') ?? '').includes('A00');
			return respond(200, eventsBody([first ? withStatus('E1', 'onsale') : rawEvent({ id: 'E2' })]));
		});
		await settle(client.getEventsByAttraction(ids(50)));
		vi.setSystemTime(NOW + 60_000);
		status = 'canceled';
		expect((await settle(client.getEvent('E1', { refresh: true })))?.status).toBe('canceled');

		// 60 ids: the first chunk of 50 is the cached entry, the second one a request.
		vi.setSystemTime(NOW + 120_000);
		const list = await settle(client.getEventsByAttraction(ids(60)));
		expect(list.events.map((entry) => entry.id).sort()).toEqual(['E1', 'E2']);
		expect(calls.map((call) => call.path)).toEqual(['/events.json', '/events/E1.json', '/events.json']);

		expect((await settle(client.getEvent('E1')))?.status).toBe('canceled');
		// The chunk that did come from the network is indexed.
		expect((await settle(client.getEvent('E2')))?.id).toBe('E2');
		expect(calls).toHaveLength(3);
	});

	it('indexes the network copy of an event that a cached chunk and a network chunk both carry', async () => {
		let name = 'First reading';
		const { client, calls } = testClient(({ path }) =>
			path === '/events.json'
				? respond(200, eventsBody([rawEvent({ id: 'E1', name })]))
				: respond(500, {}),
		);
		await settle(client.getEventsByAttraction(ids(50)));
		client.reset();
		vi.setSystemTime(NOW + 60_000);
		name = 'Second reading';
		const list = await settle(client.getEventsByAttraction(ids(60)));
		expect(list.events.map((entry) => entry.name)).toEqual(['Second reading']);
		expect((await settle(client.getEvent('E1')))?.name).toBe('Second reading');
		expect(calls.map((call) => call.path)).toEqual(['/events.json', '/events.json']);
	});

	it('keeps a single fetch that landed while a later chunk of a list was still loading', async () => {
		const secondChunk = deferred<ReturnType<typeof respond>>();
		const { client, calls } = testClient(({ path, params }) => {
			if (path.startsWith('/events/')) return respond(200, withStatus('E1', 'canceled'));
			return (params.get('attractionId') ?? '').includes('A00')
				? respond(200, eventsBody([withStatus('E1', 'onsale')]))
				: secondChunk.promise;
		});
		const list = client.getEventsByAttraction(ids(60));
		await vi.advanceTimersByTimeAsync(10);
		expect(calls.map((call) => call.path)).toEqual(['/events.json', '/events.json']);

		// The first chunk (E1 `onsale`) is in; the list is not finished. The single event is read now.
		vi.setSystemTime(NOW + 60_000);
		expect((await settle(client.getEvent('E1')))?.status).toBe('canceled');

		vi.setSystemTime(NOW + 120_000);
		secondChunk.resolve(respond(200, eventsBody([rawEvent({ id: 'E2' })])));
		await settle(list);
		// The list indexes its events on completion, each with the time ITS chunk arrived.
		expect((await settle(client.getEvent('E1')))?.status).toBe('canceled');
		expect((await settle(client.getEvent('E2')))?.id).toBe('E2');
		expect(calls).toHaveLength(3);
	});

	it('does not let a response that arrived earlier replace one that arrived later', async () => {
		let name = 'Listed';
		const { client } = testClient(({ path }) =>
			path === '/events.json'
				? respond(200, eventsBody([rawEvent({ id: 'E1', name })]))
				: respond(200, rawEvent({ id: 'E1', name: 'Single' })),
		);
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 60_000);
		await settle(client.getEvent('E1', { refresh: true }));
		// A list read from the cache (fetched a minute before the single event) writes nothing.
		name = 'Listed again';
		await settle(client.getEventsByVenue('V1'));
		expect((await settle(client.getEvent('E1')))?.name).toBe('Single');
		// A list fetched after it does.
		vi.setSystemTime(NOW + 120_000);
		await settle(client.getEventsByVenue('V1', { refresh: true }));
		expect((await settle(client.getEvent('E1')))?.name).toBe('Listed again');
	});
});

describe('remembered packages', () => {
	it('are not attached once they are older than 24 h', async () => {
		const listed = [
			rawEvent({ id: 'E1' }),
			rawEvent({ id: 'E2', name: 'Nova Lark - Tidewater Tour | Box Seat' }),
		];
		const { client } = testClient(({ path }) =>
			path === '/events.json' ? respond(200, eventsBody(listed)) : respond(200, rawEvent({ id: 'E1' })),
		);
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 23 * HOUR);
		expect((await settle(client.getEvent('E1')))?.packages).toHaveLength(1);
		vi.setSystemTime(NOW + 25 * HOUR);
		expect((await settle(client.getEvent('E1', { refresh: true })))?.packages).toBeUndefined();
	});
});
