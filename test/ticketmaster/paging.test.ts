import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TicketmasterDeepPagingError } from '../../src/ticketmaster/index';
import { collectPages, ticketmasterMaxPagesFor } from '../../src/ticketmaster/paging';
import { NOW, eventsBody, rawEvent, respond, settle, testClient } from './fixtures';

interface Item {
	id?: string;
}

function pagesOf(...pages: Item[][]) {
	const requested: number[] = [];
	async function fetchPage(page: number) {
		requested.push(page);
		return { items: pages[page] ?? [] };
	}
	return { fetchPage, requested };
}

function items(prefix: string, count: number): Item[] {
	return Array.from({ length: count }, (_, index) => ({ id: `${prefix}${String(index)}` }));
}

describe('collectPages', () => {
	it('yields once per page gap and never for a single page', async () => {
		const onPageBoundary = vi.fn(async () => {});
		const three = pagesOf(items('a', 2), items('b', 2), items('c', 1));
		await collectPages(three.fetchPage, { pageSize: 2, maxPages: 10, onPageBoundary });
		expect(onPageBoundary).toHaveBeenCalledTimes(2);

		onPageBoundary.mockClear();
		const one = pagesOf(items('a', 1));
		await collectPages(one.fetchPage, { pageSize: 2, maxPages: 10, onPageBoundary });
		expect(onPageBoundary).not.toHaveBeenCalled();
	});

	it('yields a macrotask between pages by default, not a microtask', async () => {
		vi.useFakeTimers();
		try {
			const two = pagesOf(items('a', 2), items('b', 1));
			const collected = collectPages(two.fetchPage, { pageSize: 2, maxPages: 10 });
			// Microtasks alone do not reach the second page: it waits for a timer.
			for (let turn = 0; turn < 20; turn++) await Promise.resolve();
			expect(two.requested).toEqual([0]);
			expect(vi.getTimerCount()).toBe(1);
			await vi.advanceTimersByTimeAsync(0);
			expect(two.requested).toEqual([0, 1]);
			expect((await collected).items).toHaveLength(3);
		} finally {
			vi.useRealTimers();
		}
	});

	it('stops on the first short page', async () => {
		const pages = pagesOf(items('a', 2), items('b', 1), items('c', 2));
		const collected = await collectPages(pages.fetchPage, {
			pageSize: 2,
			maxPages: 10,
			onPageBoundary: async () => {},
		});
		expect(pages.requested).toEqual([0, 1]);
		expect(collected.items).toHaveLength(3);
	});

	it('respects the page ceiling', async () => {
		const pages = pagesOf(items('a', 2), items('b', 2), items('c', 2));
		const collected = await collectPages(pages.fetchPage, {
			pageSize: 2,
			maxPages: 2,
			onPageBoundary: async () => {},
		});
		expect(pages.requested).toEqual([0, 1]);
		expect(collected.items).toHaveLength(4);
	});

	it('dedupes across page snapshots by id and keeps items without a key', async () => {
		const pages = pagesOf([{ id: 'x' }, { id: 'y' }], [{ id: 'y' }, {}, {}], []);
		const collected = await collectPages(pages.fetchPage, {
			pageSize: 2,
			maxPages: 10,
			dedupeKey: (item) => item.id,
			onPageBoundary: async () => {},
		});
		expect(collected.items).toEqual([{ id: 'x' }, { id: 'y' }, {}, {}]);
	});

	it('reports truncated when the ceiling stops a full last page, not on a short page', async () => {
		const full = pagesOf(items('a', 2), items('b', 2));
		expect(
			(await collectPages(full.fetchPage, { pageSize: 2, maxPages: 2, onPageBoundary: async () => {} }))
				.truncated,
		).toBe(true);

		const short = pagesOf(items('a', 2), items('b', 1));
		expect(
			(
				await collectPages(short.fetchPage, {
					pageSize: 2,
					maxPages: 2,
					onPageBoundary: async () => {},
				})
			).truncated,
		).toBe(false);
	});

	it('is not truncated when the full last page reaches the reported total', async () => {
		const requested: number[] = [];
		const collected = await collectPages(
			async (page) => {
				requested.push(page);
				return { items: items(`p${String(page)}-`, 2), total: 4 };
			},
			{ pageSize: 2, maxPages: 2, onPageBoundary: async () => {} },
		);
		expect(requested).toEqual([0, 1]);
		expect(collected).toMatchObject({ truncated: false, total: 4 });
	});
});

describe('ticketmasterMaxPagesFor', () => {
	it('keeps (page + 1) * size within 1000', () => {
		expect(ticketmasterMaxPagesFor(100)).toBe(10);
		expect(ticketmasterMaxPagesFor(200)).toBe(5);
		expect(ticketmasterMaxPagesFor(150)).toBe(6);
		expect(ticketmasterMaxPagesFor(1)).toBe(1000);
	});

	it('rounds down at sizes that do not divide 1000, and counts a size above 200 as 200', () => {
		expect(ticketmasterMaxPagesFor(7)).toBe(142);
		expect(ticketmasterMaxPagesFor(3)).toBe(333);
		expect(ticketmasterMaxPagesFor(199)).toBe(5);
		expect(ticketmasterMaxPagesFor(130)).toBe(7);
		expect(ticketmasterMaxPagesFor(300)).toBe(5);
	});
});

describe('the deep-paging cap in the client', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('refuses a page past the cap without a fetch', async () => {
		const { client, calls } = testClient(() => respond(200, eventsBody([])));
		await expect(settle(client.searchEvents({ size: 100, page: 10 }))).rejects.toBeInstanceOf(
			TicketmasterDeepPagingError,
		);
		await expect(settle(client.searchEvents({ size: 200, page: 5 }))).rejects.toMatchObject({
			size: 200,
			page: 5,
		});
		await expect(
			settle(client.searchAttractions('Nova Lark', { size: 200, page: 5 })),
		).rejects.toBeInstanceOf(TicketmasterDeepPagingError);
		await expect(settle(client.searchVenues('arena', { size: 50, page: 20 }))).rejects.toBeInstanceOf(
			TicketmasterDeepPagingError,
		);
		expect(calls).toHaveLength(0);

		await settle(client.searchEvents({ size: 100, page: 9 }));
		expect(calls[0]?.params.get('page')).toBe('9');
	});

	it('refuses a page reaching past item 1000 at a size that does not divide 1000', async () => {
		const { client, calls } = testClient(() => respond(200, eventsBody([])));
		// Size 150: page 6 holds items 900..1049, page 5 items 750..899.
		await expect(settle(client.searchEvents({ size: 150, page: 6 }))).rejects.toMatchObject({
			size: 150,
			page: 6,
		});
		await expect(settle(client.searchVenues('arena', { size: 150, page: 6 }))).rejects.toBeInstanceOf(
			TicketmasterDeepPagingError,
		);
		expect(calls).toHaveLength(0);
		await settle(client.searchEvents({ size: 150, page: 5 }));
		await settle(client.searchAttractions('Nova Lark', { size: 150, page: 5 }));
		expect(calls.map((call) => call.params.get('page'))).toEqual(['5', '5']);
	});

	it('stops a drain at the cap and reports the list as truncated', async () => {
		const { client, calls } = testClient(({ params }) => {
			const page = Number(params.get('page') ?? '0');
			const events = Array.from({ length: 200 }, (_, index) =>
				rawEvent({ id: `E${String(page)}-${String(index)}` }),
			);
			return respond(200, eventsBody(events, { totalElements: 2400, size: 200, number: page }));
		});
		const list = await settle(client.listEvents({ countryCode: 'DE', size: 200 }));
		expect(calls).toHaveLength(5);
		expect(calls.map((call) => call.params.get('page'))).toEqual([null, '1', '2', '3', '4']);
		expect(list.events).toHaveLength(1000);
		expect(list.truncated).toBe(true);
	});

	it('reports a list that ended on a short page as complete', async () => {
		const { client } = testClient(() => respond(200, eventsBody([rawEvent()])));
		const list = await settle(client.listEvents({ countryCode: 'DE' }));
		expect(list.truncated).toBe(false);
	});

	it('refuses a maxItems that is not a whole number of at least 1 with RangeError, on every path, without a request', async () => {
		const { client, calls } = testClient(() => respond(200, eventsBody([rawEvent()])));
		const circle = { latitude: 52.5, longitude: 13.4, radius: 10 };
		for (const maxItems of [0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY, '5' as unknown as number]) {
			const reads = [
				() => client.listEvents({ countryCode: 'DE' }, { maxItems }),
				() => client.getEventsByAttraction('A1', { maxItems }),
				() => client.getEventsByVenue('V1', { maxItems }),
				() => client.getEventsNear(circle, { maxItems }),
				() => client.getEventsForArtist({ name: 'Nova Lark' }, { maxItems }),
				() => client.getEventsForArtist({ name: 'Nova Lark', attractionId: 'A1' }, { maxItems }),
			];
			for (const read of reads) {
				const failure: unknown = await settle(read()).catch((error: unknown) => error);
				expect(failure, String(maxItems)).toBeInstanceOf(RangeError);
				expect((failure as Error).message).toBe(
					`ticketmaster: \`maxItems\` must be a whole number of at least 1, got ${String(maxItems)}.`,
				);
			}
		}
		expect(calls).toHaveLength(0);
	});

	it('stops at maxItems, rounded up to whole pages, and says so', async () => {
		const { client, calls } = testClient(({ params }) => {
			const page = Number(params.get('page') ?? '0');
			const size = Number(params.get('size'));
			const events = Array.from({ length: size }, (_, index) =>
				rawEvent({ id: `E${String(page)}-${String(index)}` }),
			);
			return respond(200, eventsBody(events, { totalElements: 1000, size, number: page }));
		});
		const list = await settle(client.listEvents({ countryCode: 'DE' }, { maxItems: 250 }));
		expect(calls.map((call) => call.params.get('size'))).toEqual(['200', '200']);
		expect(list.events).toHaveLength(400);
		expect(list.truncated).toBe(true);
	});

	it('asks for one page of maxItems when it fits into the largest page', async () => {
		const { client, calls } = testClient(({ params }) =>
			respond(
				200,
				eventsBody(
					Array.from({ length: Number(params.get('size')) }, (_, index) =>
						rawEvent({ id: `E${String(index)}` }),
					),
					{ totalElements: 600, size: Number(params.get('size')) },
				),
			),
		);
		const list = await settle(client.listEvents({ countryCode: 'DE' }, { maxItems: 150 }));
		expect(calls.map((call) => call.params.get('size'))).toEqual(['150']);
		expect(list.events).toHaveLength(150);
		expect(list.truncated).toBe(true);
	});
});
