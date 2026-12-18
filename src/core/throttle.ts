import { createClock, remainingMs, type Countdown } from './clock';
import { configFailure, nonNegativeNumber, positiveNumber, type Fail } from './config';
import { MusicApiError } from './errors';
import { resolvePlace, type QueueDeadline, type QueuePlace } from './queue';
import type { RateLimiter } from './rate-limiter';
import { sleep } from './timeout';

/** The defaults of `createThrottle`. */
export const DEFAULT_THROTTLE_BASE_DELAY_MS = 5_000;
export const DEFAULT_THROTTLE_MAX_DELAY_MS = 60_000;
export const DEFAULT_THROTTLE_MAX_PAUSE_MS = 300_000;
export const DEFAULT_THROTTLE_MAX_WAIT_MS = 10_000;

export interface ThrottleOptions {
	/** The pause after a throttle answer that names no `Retry-After`. It doubles with every
	 *  further throttle answer and starts at this figure again after the first answer that is
	 *  not one. Default `DEFAULT_THROTTLE_BASE_DELAY_MS` (5 000); a non-negative number, `0`:
	 *  no pause without a `Retry-After`. */
	baseDelayMs?: number | undefined;
	/** The ceiling of that doubling. Default `DEFAULT_THROTTLE_MAX_DELAY_MS` (60 000); a
	 *  non-negative number. */
	maxDelayMs?: number | undefined;
	/** The longest pause ONE answer starts, whatever its `Retry-After` says. Default
	 *  `DEFAULT_THROTTLE_MAX_PAUSE_MS` (300 000); a positive number. A mistaken or hostile
	 *  header (a date decades ahead) would otherwise close the client for the life of the
	 *  process; after the bounded pause the next request is sent, and a server that still
	 *  declines starts the next pause. */
	maxPauseMs?: number | undefined;
	/** The longest a request waits for a pause to end. A request that would wait longer is not
	 *  sent: it is refused at once, before queueing and while it waits for the pause or for a
	 *  governed limiter. One that is queued behind a running request for a slot (a semaphore,
	 *  which the throttle does not govern) is refused only when it gets that slot. Default
	 *  `DEFAULT_THROTTLE_MAX_WAIT_MS` (10 000); a non-negative number, `0` never waits. */
	maxWaitMs?: number | undefined;
}

/** The refusal of a request a pause keeps back for longer than `maxWaitMs`, given what is left
 *  of the pause; typically the module's `RateLimitError` with `retryAfterMs`. */
export type ThrottleRefusal = (remainingMs: number) => Error;

/**
 * ONE pause for every request of a client after the server declined one (a 429, a throttling
 * 503): the server's verdict is about the client, so a request already queued must not go out
 * inside the pause any more than the one that was declined. `Retry-After` is honoured up to
 * `maxPauseMs`; without one the pause is `baseDelayMs`, doubling per further throttle answer up
 * to `maxDelayMs`. Answers to requests that were already on the wire when the pause began
 * belong to the same burst and do not double it again. A later, shorter `Retry-After` never
 * shortens a pause in force.
 *
 * Measured on a monotonic clock: a system clock set back does not lengthen a pause.
 *
 * How a client uses it: `admit` before queueing a request (refuses at once when the pause left
 * exceeds `maxWaitMs`); `wait` once the request holds its slot, right before sending; `turn`
 * in place of `limiter.acquire` for every rate limiter given to `govern`; `throttled` with the
 * server's `Retry-After` when an answer declined; `answered` for every other answer.
 */
export interface Throttle {
	/** A throttle answer: starts or extends the pause and returns the pause THIS answer asked
	 *  for, bounded, in ms. Waiters of the governed limiters are held back for a pause they may
	 *  sit out and rejected (through `turn`, with the refusal) for a longer one. */
	throttled(retryAfterMs?: number): number;
	/** An answer that is not a throttle: the next unnamed pause starts at `baseDelayMs` again. */
	answered(): void;
	/** What is left of the pause in force, in ms; 0 for none. */
	remainingMs(): number;
	/** Throws `refuse(left)` when the pause left exceeds `maxWaitMs`. */
	admit(refuse: ThrottleRefusal): void;
	/** Waits out the pause in force, measured again after every wake: a pause started or
	 *  extended during the wait is waited out too. Rejects with `refuse(left)` when the pause
	 *  left exceeds `maxWaitMs`, and with the deadline's `TimeoutError` when it would outlast
	 *  the `deadline` of `place`. */
	wait(refuse: ThrottleRefusal, place?: QueuePlace): Promise<void>;
	/** `limiter.acquire(place)`, with a block the throttle put on the limiter read as the
	 *  pause it stands for: waited out when it is short enough, refused when it is not. */
	turn(limiter: RateLimiter, refuse: ThrottleRefusal, place?: number | QueuePlace): Promise<void>;
	/** Holds `limiter` back for every pause from now on. */
	govern(limiter: RateLimiter): void;
}

const OPTION_FIELDS: readonly string[] = ['baseDelayMs', 'maxDelayMs', 'maxPauseMs', 'maxWaitMs'];

/** Where a throttle is configured, for its error messages. */
export interface ThrottleContext {
	/** Carried by every `ConfigError` and error of the throttle, and prefixes its message. */
	provider?: string | undefined;
	/** The option the throttle options were passed as (`throttle`): the messages then name
	 *  `throttle.maxPauseMs` instead of `maxPauseMs`. */
	field?: string | undefined;
}

/** A throttle; a wrong option is a `ConfigError` carrying `provider`. */
export function createThrottle(options?: ThrottleOptions, context?: ThrottleContext): Throttle {
	const provider = context?.provider;
	const prefix = provider === undefined ? '' : `${provider}: `;
	const where = context?.field === undefined ? '' : `${context.field}.`;
	const fail: Fail = configFailure(provider);
	if (options !== undefined) {
		if (typeof options !== 'object' || options === null || Array.isArray(options)) {
			fail(
				context?.field === undefined
					? 'the throttle options must be an object.'
					: `\`${context.field}\` must be an object.`,
			);
		}
		for (const field of Object.keys(options)) {
			if (!OPTION_FIELDS.includes(field)) {
				fail(
					context?.field === undefined
						? `unknown throttle option \`${field}\`; the options are ${OPTION_FIELDS.join(', ')}.`
						: `unknown option \`${where}${field}\`; the options are ${OPTION_FIELDS.join(', ')}.`,
				);
			}
		}
	}
	function duration(name: string, value: unknown, fallback: number, positive: boolean): number {
		const ms = value === undefined ? fallback : value;
		return (positive ? positiveNumber : nonNegativeNumber)(fail, `${where}${name}`, ms);
	}
	const baseDelayMs = duration('baseDelayMs', options?.baseDelayMs, DEFAULT_THROTTLE_BASE_DELAY_MS, false);
	const maxDelayMs = duration('maxDelayMs', options?.maxDelayMs, DEFAULT_THROTTLE_MAX_DELAY_MS, false);
	const maxPauseMs = duration('maxPauseMs', options?.maxPauseMs, DEFAULT_THROTTLE_MAX_PAUSE_MS, true);
	const maxWaitMs = duration('maxWaitMs', options?.maxWaitMs, DEFAULT_THROTTLE_MAX_WAIT_MS, false);

	const clock = createClock();
	let pause: Countdown | undefined;
	let consecutive = 0;
	const governed: RateLimiter[] = [];
	/** What a governed limiter rejects its waiters with while blocked; `turn` reads it as the
	 *  pause and replaces it with the caller's refusal. Never reaches a caller. */
	const blocked = new MusicApiError(`${prefix}paused after a throttle answer`, { provider });

	function left(): number {
		return Math.max(0, remainingMs(pause, clock.now()));
	}

	function throttled(retryAfterMs?: number): number {
		const now = clock.now();
		const before = Math.max(0, remainingMs(pause, now));
		const sameBurst = before > 0;
		const step = sameBurst ? Math.max(0, consecutive - 1) : consecutive;
		const named =
			typeof retryAfterMs === 'number' && retryAfterMs > 0 && !Number.isNaN(retryAfterMs)
				? retryAfterMs
				: undefined;
		const asked = named ?? Math.min(baseDelayMs * 2 ** step, maxDelayMs);
		const bounded = Math.min(asked, maxPauseMs);
		if (!sameBurst) consecutive++;
		const remaining = Math.max(before, bounded);
		if (remaining > 0) pause = { at: now, ms: remaining };
		for (const limiter of governed) {
			if (remaining <= 0) break;
			// Waiting turns: held for a pause they may sit out, rejected for one longer than a
			// caller should hang.
			if (remaining > maxWaitMs) limiter.block(now.wall + remaining, blocked);
			else limiter.pause(remaining);
		}
		return bounded;
	}

	function answered(): void {
		consecutive = 0;
	}

	function admit(refuse: ThrottleRefusal): void {
		const ms = left();
		if (ms > maxWaitMs) throw refuse(ms);
	}

	function deadlineOf(place: number | QueuePlace | undefined): QueueDeadline | undefined {
		return typeof place === 'object' && place !== null ? place.deadline : undefined;
	}

	/** Waits `ms` (at least a millisecond) unless that is longer than a caller may wait or
	 *  than its deadline allows. */
	async function sitOut(
		ms: number,
		refuse: ThrottleRefusal,
		deadline: QueueDeadline | undefined,
	): Promise<void> {
		if (ms > maxWaitMs) throw refuse(ms);
		const wait = Math.max(1, Math.ceil(ms));
		if (deadline !== undefined && wait >= deadline.remainingMs()) throw deadline.error();
		await sleep(wait);
	}

	async function wait(refuse: ThrottleRefusal, place?: QueuePlace): Promise<void> {
		const deadline = deadlineOf(place);
		for (let ms = left(); ms > 0; ms = left()) await sitOut(ms, refuse, deadline);
	}

	async function turn(
		limiter: RateLimiter,
		refuse: ThrottleRefusal,
		place?: number | QueuePlace,
	): Promise<void> {
		// Validated once, up front: a wrong place is the caller's error, not a refusal.
		resolvePlace(place);
		const deadline = deadlineOf(place);
		for (;;) {
			try {
				await limiter.acquire(place);
				return;
			} catch (error) {
				if (error !== blocked) throw error;
				// The block ends with the pause. A timer that fires a moment early still finds it
				// in force: that moment is waited out, never turned into a refusal after the wait.
				await sitOut(left(), refuse, deadline);
			}
		}
	}

	function govern(limiter: RateLimiter): void {
		if (!governed.includes(limiter)) governed.push(limiter);
	}

	return { throttled, answered, remainingMs: left, admit, wait, turn, govern };
}
