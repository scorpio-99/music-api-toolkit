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

export interface WikimediaGateSettings {
	actionConcurrency: number;
	restConcurrency: number;
	metricsConcurrency: number;
	minIntervalMs: number;
	requestsPerMinute: number;
	backoffBaseMs: number;
	backoffMaxMs: number;
	maxCooldownWaitMs: number;
}

export interface WikimediaGate {
	/**
	 * Runs `task` in a slot of `lane`, after the pause in force, the lane's spacing and the
	 * minute budget. When the pause would last longer than the tolerated wait, `task` is not
	 * run and the call rejects with `refuse(remainingMs)`.
	 */
	run<T>(
		lane: WikimediaLane,
		priority: WikimediaRequestPriority,
		task: () => Promise<T>,
		refuse: (remainingMs: number) => Error,
	): Promise<T>;
	/** A throttle answer: pauses every lane. Returns the pause this answer asked for, in ms. */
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

const MINUTE_MS = 60_000;

function assertDuration(name: string, value: number): void {
	if (!Number.isFinite(value) || value < 0) {
		throw new ConfigError(`\`${name}\` must be a non-negative number, got ${String(value)}.`);
	}
}

/**
 * The limits of ONE client: three lanes, a minute budget across them and one pause mark.
 * All state lives in the returned object; two gates share nothing, so two clients in one
 * process send twice the permitted rate.
 */
export function createWikimediaGate(settings: WikimediaGateSettings): WikimediaGate {
	assertDuration('limits.minIntervalMs', settings.minIntervalMs);
	assertDuration('backoff.baseMs', settings.backoffBaseMs);
	assertDuration('backoff.maxMs', settings.backoffMaxMs);
	assertDuration('maxCooldownWaitMs', settings.maxCooldownWaitMs);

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
	const budget = createRateLimiter({ maxPerWindow: settings.requestsPerMinute, windowMs: MINUTE_MS });
	const limiters: RateLimiter[] = [budget];
	for (const lane of Object.values(lanes)) {
		if (lane.pacer !== undefined) limiters.push(lane.pacer);
	}

	/** What a blocked limiter rejects its waiters with; replaced by `refuse` before it leaves. */
	const refused = new MusicApiError('wikimedia: paused after a throttle answer');
	let cooldownUntil = 0;
	let consecutiveThrottles = 0;

	async function turn(
		limiter: RateLimiter | undefined,
		rank: number,
		refuse: (ms: number) => Error,
	): Promise<void> {
		if (limiter === undefined) return;
		try {
			await limiter.acquire(rank);
		} catch (error) {
			if (error !== refused) throw error;
			throw refuse(Math.max(0, cooldownUntil - Date.now()));
		}
	}

	function run<T>(
		lane: WikimediaLane,
		priority: WikimediaRequestPriority,
		task: () => Promise<T>,
		refuse: (remainingMs: number) => Error,
	): Promise<T> {
		const rank = priority === 'high' ? 0 : 1;
		const { semaphore, pacer } = lanes[lane];
		// Checked before queueing as well: a caller must not sit in a lane's queue only to be
		// refused when its turn comes.
		const ahead = cooldownUntil - Date.now();
		if (ahead > settings.maxCooldownWaitMs) return Promise.reject(refuse(ahead));

		return semaphore.run(async () => {
			// Waited out while HOLDING the slot, which keeps the queue behind it waiting too.
			// Once, not in a loop: a throttle during this wait pauses or blocks the limiters
			// below, and those are what keeps a request from being sent inside a pause.
			const wait = cooldownUntil - Date.now();
			if (wait > settings.maxCooldownWaitMs) throw refuse(wait);
			if (wait > 0) await sleep(wait);
			await turn(pacer, rank, refuse);
			await turn(budget, rank, refuse);
			return task();
		}, rank);
	}

	function throttled(retryAfterMs: number | undefined): number {
		const now = Date.now();
		// Answers to requests that were already on the wire when the pause began belong to the
		// same burst: they do not double the pause a second time.
		const sameBurst = now < cooldownUntil;
		const step = sameBurst ? Math.max(0, consecutiveThrottles - 1) : consecutiveThrottles;
		const pause = retryAfterMs ?? Math.min(settings.backoffBaseMs * 2 ** step, settings.backoffMaxMs);
		if (!sameBurst) consecutiveThrottles++;

		cooldownUntil = Math.max(cooldownUntil, now + pause);
		const remaining = cooldownUntil - now;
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
