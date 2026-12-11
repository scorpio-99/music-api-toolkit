import {
	ConfigError,
	DEFAULT_RATE_MARGIN_MS,
	createRateLimiter,
	createSemaphore,
	createStallBreaker,
	createThrottle,
	type QueueDeadline,
	type QueuePlace,
	type QueueTicket,
	type RateLimiter,
	type Semaphore,
	type StallBreaker,
	type StallBreakerOptions,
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
	/** One breaker per lane with these options; `false`: none. */
	stallBreaker: StallBreakerOptions | false | undefined;
}

/** Where one request stands: its priority, the call it belongs to and its queue bound. */
interface WikimediaGatePlace {
	priority: WikimediaRequestPriority;
	ticket: QueueTicket | undefined;
	deadline: QueueDeadline | undefined;
}

interface WikimediaGate {
	/**
	 * Runs `task` (the request) in a slot of `lane` once the lane's turn to send has come: after
	 * the pause in force, the lane's spacing, the minute budget and the second budget. When the
	 * pause would last longer than the tolerated wait, `task` is not run and the call rejects
	 * with `refuse(remainingMs)`; while the lane's stall breaker is open it rejects with
	 * `StalledError`; when the place's deadline is spent first, with its `TimeoutError`.
	 */
	run<T>(
		lane: WikimediaLane,
		place: WikimediaGatePlace,
		task: () => Promise<T>,
		refuse: (remainingMs: number) => Error,
	): Promise<T>;
	/** A throttle answer: pauses every lane. Returns the pause this answer asked for, in ms:
	 *  `retryAfterMs` or the back-off step, never more than `maxCooldownMs`. */
	throttled(retryAfterMs: number | undefined): number;
	/** An answer that is not a throttle: the next unnamed pause starts at the base again. */
	answered(): void;
	/** Holds back the requests of `lane` that have not been sent yet. */
	pauseLane(lane: WikimediaLane, ms: number): void;
}

interface LaneState {
	/** The lane's concurrency: a slot is held from the turn to the end of the body read. */
	slots: Semaphore;
	/** One slot holder at a time on its way to the wire (pause, spacing, budgets): two slot
	 *  holders of one lane cannot leave the shared budgets together. */
	dispatch: Semaphore;
	/** The lane's spacing; absent when it is switched off. Besides its own spacing between the
	 *  turns it hands out, it is paused for the spacing the moment a request is SENT: the gap
	 *  is kept between the requests as sent, also when a shared budget held one back. */
	pacer: RateLimiter | undefined;
	breaker: StallBreaker;
}

const PROVIDER = 'wikimedia';
const SECOND_MS = 1_000;
const MINUTE_MS = 60_000;

const RANK_BY_PRIORITY: Readonly<Record<WikimediaRequestPriority, number>> = {
	high: 0,
	normal: 1,
	low: 2,
};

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
 * The limits of ONE client: three lanes, a second budget and a minute budget across them, one
 * pause for every lane and a stall breaker per lane. All state lives in the returned object;
 * two gates share nothing, so two clients in one process together send up to twice what one is
 * configured for.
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

	const throttle = createThrottle(
		{
			baseDelayMs: settings.retryBaseDelayMs,
			maxDelayMs: settings.retryMaxDelayMs,
			maxPauseMs: settings.maxCooldownMs,
			maxWaitMs: settings.maxCooldownWaitMs,
		},
		{ provider: PROVIDER },
	);

	function createLane(concurrency: number, name: WikimediaLane): LaneState {
		return {
			slots: createSemaphore(concurrency),
			dispatch: createSemaphore(1),
			pacer:
				settings.minIntervalMs > 0
					? createRateLimiter({ minSpacingMs: settings.minIntervalMs })
					: undefined,
			breaker: createStallBreaker(settings.stallBreaker, {
				provider: PROVIDER,
				subject: `the ${name} lane`,
			}),
		};
	}

	const lanes: Record<WikimediaLane, LaneState> = {
		action: createLane(settings.actionConcurrency, 'action'),
		rest: createLane(settings.restConcurrency, 'rest'),
		metrics: createLane(settings.metricsConcurrency, 'metrics'),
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
	// Every limiter a request waits in is held back by a pause, and rejects its waiters for one
	// longer than they may wait: nothing waits out a pause it will be refused after.
	for (const limiter of [minuteBudget, secondBudget, ...Object.values(lanes).map((lane) => lane.pacer)]) {
		if (limiter !== undefined) throttle.govern(limiter);
	}
	/** The spacing measured from a send; the margin is the one the pacer adds to its own. */
	const spacingMs = settings.minIntervalMs + DEFAULT_RATE_MARGIN_MS;

	async function turn(
		limiter: RateLimiter | undefined,
		place: QueuePlace,
		refuse: (remainingMs: number) => Error,
	): Promise<void> {
		if (limiter !== undefined) await throttle.turn(limiter, refuse, place);
	}

	/** The way to the wire, inside the lane's dispatch slot. */
	async function dispatchOne(
		state: LaneState,
		place: QueuePlace,
		refuse: (remainingMs: number) => Error,
	): Promise<void> {
		for (;;) {
			state.breaker.check();
			// Waited out while holding the lane's slot, which keeps the lane's queue waiting too.
			await throttle.wait(refuse, place);
			await turn(state.pacer, place, refuse);
			await turn(minuteBudget, place, refuse);
			// LAST, so that it counts the requests as they start: a turn taken before the wait on
			// another limiter is old by the time it is used, and several of those would then
			// start together.
			await turn(secondBudget, place, refuse);
			// A throttle answer that arrived during the turns started a pause the turns did not
			// see when no budget is configured: the request must not go out inside it. The turns
			// are taken again after it, which only ever sends less.
			if (throttle.remainingMs() <= 0) break;
		}
		state.breaker.check();
		state.pacer?.pause(spacingMs);
	}

	function run<T>(
		lane: WikimediaLane,
		request: WikimediaGatePlace,
		task: () => Promise<T>,
		refuse: (remainingMs: number) => Error,
	): Promise<T> {
		const state = lanes[lane];
		const place: QueuePlace = {
			priority: RANK_BY_PRIORITY[request.priority],
			ticket: request.ticket,
			deadline: request.deadline,
		};
		// Checked before queueing as well: a caller must not sit in a lane's queue only to be
		// refused when its turn comes.
		try {
			state.breaker.check();
			throttle.admit(refuse);
		} catch (error) {
			return Promise.reject(error);
		}

		async function inSlot(): Promise<T> {
			// Again once the slot is held: what happened while the request queued decides before
			// it waits out the lane's spacing.
			state.breaker.check();
			throttle.admit(refuse);
			await state.dispatch.run(() => dispatchOne(state, place, refuse), place);
			return state.breaker.observe(task);
		}
		// The lane slot first, then the place under the overall ceiling: a request waiting for
		// its lane holds no place another lane could use.
		return state.slots.run(() => (overall === undefined ? inSlot() : overall.run(inSlot, place)), place);
	}

	function pauseLane(lane: WikimediaLane, ms: number): void {
		const state = lanes[lane];
		// The pacer when there is one: a throttle answer then turns the pause into a refusal at
		// once, where the dispatch slot only checks again when it is handed out.
		if (state.pacer !== undefined) state.pacer.pause(ms);
		else state.dispatch.pause(ms);
	}

	return {
		run,
		throttled: (retryAfterMs) => throttle.throttled(retryAfterMs),
		answered: () => throttle.answered(),
		pauseLane,
	};
}
