import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { safeLogger, silentLogger, type Logger } from '../../src/core/internal';
import { expectNoUnhandledRejection } from './helpers';

describe('safeLogger', () => {
	it('passes message and context through to both methods', () => {
		const lines: unknown[][] = [];
		const logger = safeLogger({
			debug: (message, context) => void lines.push(['debug', message, context]),
			warn: (message, context) => void lines.push(['warn', message, context]),
		});
		logger.debug('a', { n: 1 });
		logger.warn('b');
		expect(lines).toEqual([
			['debug', 'a', { n: 1 }],
			['warn', 'b', undefined],
		]);
	});

	it('is the silent logger for none, and keeps a method bound to its object', () => {
		expect(safeLogger()).toBe(silentLogger);
		expect(safeLogger(silentLogger)).toBe(silentLogger);
		class Collector implements Logger {
			readonly lines: string[] = [];
			debug(message: string): void {
				this.lines.push(message);
			}
			warn(message: string): void {
				this.lines.push(message);
			}
		}
		const collector = new Collector();
		safeLogger(collector).warn('kept');
		expect(collector.lines).toEqual(['kept']);
	});

	it('swallows a throw, a rejection, a missing method and a throwing getter', async () => {
		await expectNoUnhandledRejection(() => {
			// An `async` logger: not what the type asks for, and what a caller writes anyway.
			const rejecting: unknown = {
				debug: async () => Promise.reject(new Error('debug rejected')),
				warn: async () => Promise.reject(new Error('warn rejected')),
			};
			// A thenable whose `then` throws, and a rejection that is no Error.
			const odd: unknown = {
				debug: () => ({
					then() {
						throw new Error('then threw');
					},
				}),
				// eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the shape under test
				warn: async () => Promise.reject('a string'),
			};
			// Async methods made in another realm (an iframe, a `vm` context): their promises are
			// no instance of this realm's `Promise`, and they still reject.
			const foreign = runInNewContext(
				'({ debug: async () => { throw new Error("foreign debug"); }, warn: async () => { throw new Error("foreign warn"); } })',
			) as Logger;
			const hostile: Logger[] = [
				{
					debug: () => {
						throw new Error('debug threw');
					},
					warn: () => {
						throw new Error('warn threw');
					},
				},
				rejecting as Logger,
				{} as Logger,
				Object.defineProperty({ debug: () => {} } as unknown as Logger, 'warn', {
					get() {
						throw new Error('getter threw');
					},
				}),
				odd as Logger,
				foreign,
			];
			for (const logger of hostile) {
				const safe = safeLogger(logger);
				expect(() => safe.debug('x', { a: 1 })).not.toThrow();
				expect(() => safe.warn('y')).not.toThrow();
			}
		});
	});
});
