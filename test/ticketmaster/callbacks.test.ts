import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from '../../src/core/index';
import type { TicketmasterClientConfig } from '../../src/ticketmaster/index';
import { NOW, eventsBody, rawEvent, respond, settle, testClient, throttled } from './fixtures';
import type { Router } from './fixtures';

const HOUR = 60 * 60 * 1000;

/** The first list request answers, every later one fails; a 429 comes before the first answer
 *  so that `onRateLimit` and `onQuota` both fire on the way. */
function throttledThenDown(): Router {
	let lists = 0;
	return () => {
		const call = lists++;
		if (call === 0) return throttled('SpikeArrestViolation');
		if (call === 1) {
			return respond(200, eventsBody([rawEvent()]), {
				'Rate-Limit': '5000',
				'Rate-Limit-Available': '4999',
			});
		}
		return respond(500, {});
	};
}

function recordingLogger(): { logger: Logger; lines: string[] } {
	const lines: string[] = [];
	function record(message: string, context?: Record<string, unknown>): void {
		lines.push(`${message} ${JSON.stringify(context ?? {})}`);
	}
	return { logger: { debug: record, warn: record }, lines };
}

/** Runs one fresh read (429, then the answer) and one stale answer with `callbacks`, and
 *  returns the rejections nobody handled. */
async function unhandledAfter(
	callbacks: Partial<TicketmasterClientConfig>,
): Promise<{ unhandled: unknown[]; lines: string[]; answers: number[] }> {
	const unhandled: unknown[] = [];
	function note(reason: unknown): void {
		unhandled.push(reason);
	}
	process.on('unhandledRejection', note);
	try {
		const { logger, lines } = recordingLogger();
		const { client } = testClient(throttledThenDown(), {
			retry: { attempts: 1 },
			logger,
			...callbacks,
		});
		const fresh = await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 4 * HOUR);
		const stale = await settle(client.getEventsByVenue('V1'));
		// The runtime reports an unhandled rejection on a turn of the REAL event loop.
		vi.useRealTimers();
		await new Promise((resolve) => setTimeout(resolve, 20));
		return { unhandled, lines, answers: [fresh.events.length, stale.events.length] };
	} finally {
		process.off('unhandledRejection', note);
	}
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('a callback of the caller', () => {
	it('may be async and reject: the read is answered, nothing is left unhandled, each is logged', async () => {
		const { unhandled, lines, answers } = await unhandledAfter({
			onStale: async () => {
				throw new Error('stale reporter down');
			},
			onQuota: async () => {
				throw new Error('quota reporter down');
			},
			onRateLimit: () => Promise.reject(new Error('rate reporter down')),
		});
		expect(answers).toEqual([1, 1]);
		expect(unhandled).toEqual([]);
		for (const name of ['onStale', 'onQuota', 'onRateLimit']) {
			expect(
				lines.some((line) => line.includes(`\`${name}\` callback threw`)),
				name,
			).toBe(true);
		}
		expect(lines.some((line) => line.includes('stale reporter down'))).toBe(true);
	});

	it('may throw a value that cannot be printed', async () => {
		// Not an Error on purpose: a caller's code may throw anything.
		const unprintable = {
			toString(): string {
				throw new Error('no text');
			},
		} as unknown as Error;
		const { unhandled, lines, answers } = await unhandledAfter({
			onStale: () => {
				throw unprintable;
			},
			onQuota: () => Promise.reject(unprintable),
			onRateLimit: () => {
				throw unprintable;
			},
		});
		expect(answers).toEqual([1, 1]);
		expect(unhandled).toEqual([]);
		expect(lines.filter((line) => line.includes('callback threw'))).toHaveLength(3);
	});

	it('may be a thenable whose `then` throws', async () => {
		const { unhandled, answers } = await unhandledAfter({
			onStale: () => ({
				get then(): never {
					throw new Error('then broke');
				},
			}),
		});
		expect(answers).toEqual([1, 1]);
		expect(unhandled).toEqual([]);
	});

	it('may be a logger that throws or rejects, also while a callback failure is being logged', async () => {
		const throwing: Logger = {
			debug: () => {
				throw new Error('debug sink down');
			},
			warn: () => {
				throw new Error('warn sink down');
			},
		};
		const rejecting = {
			debug: () => Promise.reject(new Error('debug sink down')),
			warn: () => Promise.reject(new Error('warn sink down')),
		} as unknown as Logger;
		for (const logger of [throwing, rejecting]) {
			vi.useFakeTimers();
			vi.setSystemTime(NOW);
			const { unhandled, answers } = await unhandledAfter({
				logger,
				onStale: () => {
					throw new Error('stale reporter down');
				},
			});
			expect(answers).toEqual([1, 1]);
			expect(unhandled).toEqual([]);
		}
	});

	it('still gets its payload, and a resolving async one logs nothing', async () => {
		const onStale = vi.fn(async () => {});
		const { unhandled, lines } = await unhandledAfter({ onStale });
		expect(onStale).toHaveBeenCalledTimes(1);
		expect(onStale.mock.calls[0]).toMatchObject([{ kind: 'events:list' }]);
		expect(unhandled).toEqual([]);
		expect(lines.some((line) => line.includes('callback threw'))).toBe(false);
	});
});
