import {
	ConfigError,
	MusicApiError,
	createRateLimiter,
	createSemaphore,
	sleep,
	type RateLimiter,
	type Semaphore,
} from '../core/index';
import type { WikimediaLane } from './classify';
import type { WikimediaRequestPriority } from './types';

interface WikimediaGateSettings {
	actionConcurrency: number;
	restConcurrency: number;
	metricsConcurrency: number;
	minIntervalMs: number;
	/** `false`: no budget. */
	requestsPerSecond: number | false;
	requestsPerMinute: number | false;
	maxConcurrent: number | false;
	retryBaseDelayMs: number;
	retryMaxDelayMs: number;
	maxCooldownWaitMs: number;
	maxCooldownMs: number;
}

interface WikimediaGate {
	/**
	 * Runs `task` in a slot of `lane`, after the pause in force, the lane's spacing, the minute
	 * budget and the second budget. When the pause would last longer than the tolerated wait,
	 * `task` is not run and the call rejects with `refuse(remainingMs)`.
	 */
	run<T>(
		lane: WikimediaLane,
		priority: WikimediaRequestPriority,
		task: () => Promise<T>,
		refuse: (remainingMs: number) => Error,
	): Promise<T>;
	/** A throttle answer: pauses every lane. Returns the pause this answer started, in ms:
	 *  `retryAfterMs` or the back-off step, never more than `maxCooldownMs`. */
	throttled(retryAfterMs: number | undefined): number;
	/** An answer that is not a throttle: the next unnamed pause starts at the base again. */
	answered(): void;
	/** Holds back the requests of `lane` that have not started yet. */
	pauseLane(lane: WikimediaLane, ms: number): void;
}

interface LaneState {
	semaphore: Semaphore;
	/** Absent when the spacing is switched off. */
	pacer: RateLimiter | undefined;
}

const PROVIDER = 'wikimedia';
const SECOND_MS = 1_000;
const MINUTE_MS = 60_000;

const RANK_BY_PRIORITY: ReadonlyMap<WikimediaRequestPriority, number> = new Map([
	['high', 0],
	['normal', 1],
	['low', 2],
]);

function assertDuration(name: string, value: number): void {
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
		throw new ConfigError(
			`${PROVIDER}: \`${name}\` must be a non-negative number, got ${String(value)}.`,
			{ provider: PROVIDER },
		);
	}
}

function assertCount(name: string, value: number): void {
	if (!Number.isInteger(value) || value < 1) {
		throw new ConfigError(`${PROVIDER}: \`${name}\` must be a positive integer, got ${String(value)}.`, {
			provider: PROVIDER,
		});
	}
}

/** A budget: a positive integer, or `false` for none. */
function assertBudget(name: string, value: number | false): void {
	if (value === false) return;
	if (!Number.isInteger(value) || value < 1) {
		throw new ConfigError(
			`${PROVIDER}: \`${name}\` must be a positive integer or false, got ${String(value)}.`,
			{ provider: PROVIDER },
		);
	}
}

/**
 * The limits of ONE client: three lanes, a second budget and a minute budget across them, and
 * one pause mark. All state lives in the returned object; two gates share nothing, so two
 * clients in one process together send up to twice what one is configured for.
 */
export function createWikimediaGate(settings: WikimediaGateSettings): WikimediaGate {
	assertCount('limits.actionConcurrency', settings.actionConcurrency);
	assertCount('limits.restConcurrency', settings.restConcurrency);
	assertCount('limits.metricsConcurrency', settings.metricsConcurrency);
	assertBudget('limits.requestsPerSecond', settings.requestsPerSecond);
	assertBudget('limits.requestsPerMinute', settings.requestsPerMinute);
	assertBudget('limits.maxConcurrent', settings.maxConcurrent);
	assertDuration('limits.minIntervalMs', settings.minIntervalMs);
	assertDuration('retry.baseDelayMs', settings.retryBaseDelayMs);
	assertDuration('retry.maxDelayMs', settings.retryMaxDelayMs);
	assertDuration('maxCooldownWaitMs', settings.maxCooldownWaitMs);
	assertDuration('maxCooldownMs', settings.maxCooldownMs);
	// Every pause is cut to this bound: at 0 a throttle answer would start none at all, and the
	// next request would go straight to a server that has just declined.
	if (settings.maxCooldownMs === 0) {
		throw new ConfigError(`${PROVIDER}: \`maxCooldownMs\` must be a positive number, got 0.`, {
			provider: PROVIDER,
		});
	}

	function createLane(concurrency: number): LaneState {
		return {
			semaphore: createSemaphore(concurrency),
			pacer:
				settings.minIntervalMs > 0
					? createRateLimiter({ minSpacingMs: settings.minIntervalMs })
					: undefined,
		};
	}

	const lanes: Record<WikimediaLane, LaneState> = {
		action: createLane(settings.actionConcurrency),
		rest: createLane(settings.restConcurrency),
		metrics: createLane(settings.metricsConcurrency),
	};
	const minuteBudget =
		settings.requestsPerMinute === false
			? undefined
			: createRateLimiter({ maxPerWindow: settings.requestsPerMinute, windowMs: MINUTE_MS });
	// The provider's per-second ceiling is for the client as a whole. A spacing per lane
	// cannot keep it: three lanes at 250 ms each start twelve requests a second. The limiter
	// counts ANY span of a second (not calendar seconds) and re-reads the clock after every
	// wake, so the lanes cannot start a fifth request inside a second that began mid-burst.
	const secondBudget =
		settings.requestsPerSecond === false
			? undefined
			: createRateLimiter({ maxPerWindow: settings.requestsPerSecond, windowMs: SECOND_MS });
	/** The ceiling over all lanes; absent when there is none. */
	const overall = settings.maxConcurrent === false ? undefined : createSemaphore(settings.maxConcurrent);
	const limiters: RateLimiter[] = [];
	for (const limiter of [minuteBudget, secondBudget]) {
		if (limiter !== undefined) limiters.push(limiter);
	}
	for (const lane of Object.values(lanes)) {
		if (lane.pacer !== undefined) limiters.push(lane.pacer);
	}

	/** What a blocked limiter rejects its waiters with; replaced by `refuse` before it leaves. */
	const refused = new MusicApiError(`${PROVIDER}: paused after a throttle answer`, { provider: PROVIDER });
	let cooldownUntil = 0;
	let consecutiveThrottles = 0;

	/** What is left of the pause in force, 0 for none. */
	function cooldownLeft(): number {
		const now = Date.now();
		// No pause starts longer than `maxCooldownMs`. More than that left means the system
		// clock was set back; the mark is moved, or the pause would grow by the size of the jump.
		if (cooldownUntil - now > settings.maxCooldownMs) cooldownUntil = now + settings.maxCooldownMs;
		return Math.max(0, cooldownUntil - now);
	}

	async function turn(
		limiter: RateLimiter | undefined,
		rank: number,
		refuse: (ms: number) => Error,
	): Promise<void> {
		if (limiter === undefined) return;
		for (;;) {
			try {
				await limiter.acquire(rank);
				return;
			} catch (error) {
				if (error !== refused) throw error;
				const left = cooldownLeft();
				if (left > settings.maxCooldownWaitMs) throw refuse(left);
				// The block ends with the pause, and this caller was admitted to sit the pause
				// out. A timer that fires a moment early still finds the block in force: that
				// moment is waited out, never turned into a refusal after the wait.
				await sleep(Math.max(1, Math.ceil(left)));
			}
		}
	}

	function run<T>(
		lane: WikimediaLane,
		priority: WikimediaRequestPriority,
		task: () => Promise<T>,
		refuse: (remainingMs: number) => Error,
	): Promise<T> {
		const rank = RANK_BY_PRIORITY.get(priority) ?? 1;
		const { semaphore, pacer } = lanes[lane];
		// Checked before queueing as well: a caller must not sit in a lane's queue only to be
		// refused when its turn comes.
		const ahead = cooldownLeft();
		if (ahead > settings.maxCooldownWaitMs) return Promise.reject(refuse(ahead));

		// The lane slot first, then the place under the overall ceiling: a request waiting for
		// its lane holds no place another lane could use.
		function inPlace<R>(work: () => Promise<R>): Promise<R> {
			return overall === undefined ? work() : overall.run(work, rank);
		}

		return semaphore.run(
			() =>
				inPlace(async () => {
					// Waited out while HOLDING the slot, which keeps the queue behind it waiting too.
					// Once, not in a loop: a throttle during this wait pauses or blocks the limiters
					// below, and those are what keeps a request from being sent inside a pause.
					const wait = cooldownLeft();
					if (wait > settings.maxCooldownWaitMs) throw refuse(wait);
					if (wait > 0) await sleep(wait);
					await turn(pacer, rank, refuse);
					await turn(minuteBudget, rank, refuse);
					// LAST, so that it counts the requests as they start: a turn taken before the wait
					// on another limiter is old by the time it is used, and several of those would
					// then start together.
					await turn(secondBudget, rank, refuse);
					return task();
				}),
			rank,
		);
	}

	function throttled(retryAfterMs: number | undefined): number {
		const left = cooldownLeft();
		const now = Date.now();
		// Answers to requests that were already on the wire when the pause began belong to the
		// same burst: they do not double the pause a second time.
		const sameBurst = left > 0;
		const step = sameBurst ? Math.max(0, consecutiveThrottles - 1) : consecutiveThrottles;
		const asked =
			retryAfterMs ?? Math.min(settings.retryBaseDelayMs * 2 ** step, settings.retryMaxDelayMs);
		// The server's figure is honoured up to a bound: taken as it is, one header naming a
		// date decades ahead would refuse every request for the life of the process.
		const pause = Math.min(asked, settings.maxCooldownMs);
		if (!sameBurst) consecutiveThrottles++;

		const remaining = Math.max(left, pause);
		cooldownUntil = now + remaining;
		for (const limiter of limiters) {
			// Requests already waiting for a turn: held for a pause they may sit out, rejected
			// for one longer than a caller should hang.
			if (remaining > settings.maxCooldownWaitMs) limiter.block(cooldownUntil, refused);
			else limiter.pause(remaining);
		}
		return pause;
	}

	function answered(): void {
		consecutiveThrottles = 0;
	}

	function pauseLane(lane: WikimediaLane, ms: number): void {
		lanes[lane].semaphore.pause(ms);
	}

	return { run, throttled, answered, pauseLane };
}
