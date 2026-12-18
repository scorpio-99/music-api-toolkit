import {
	deepFreeze,
	sleep,
	wrapWithStaleOnError,
	type Cache,
	type CachePeek,
	type FetchLike,
	type Logger,
	type Semaphore,
	type StaleAnswerEvent,
	type StaleOnError,
	type StallBreaker,
	type Throttle,
} from '../core/internal';
import type { ResolvedRetry, ResolvedTtl } from './defaults';
import { APPLE_MUSIC_PROVIDER } from './errors';
import type { SecretScrubber } from './secrets';
import type { TokenState } from './token-state';
import { createAnswerReader, isEmptyList, retryAfterOf } from './transport-answers';
import { freshStored, lifetimeOf, lookFirst, storedFor } from './transport-cache';
import { attemptPlace, createFlights, inSlot, placeOf, type CallPlace, type Flight } from './transport-queue';
import { createSender } from './transport-send';
import { createTargetResolver } from './transport-target';
import type { BatchIndex, Target, Transport, TransportRequest } from './transport-types';

export { withCallTicket } from './transport-queue';
export type { BatchIndex, Query, ReadKind, Transport, TransportRequest } from './transport-types';

/** Resources a client remembers the id-list request of. Each note is a key of about a hundred
 *  characters and a reference to a request shared by its whole chunk. */
const MAX_BATCH_NOTES = 5_000;

function createBatchIndex(): BatchIndex {
	const notes = new Map<string, TransportRequest>();
	return {
		note(byIdKey, batch) {
			// Insertion order is the eviction order: a key noted again moves to the end.
			notes.delete(byIdKey);
			notes.set(byIdKey, batch);
			if (notes.size > MAX_BATCH_NOTES) {
				const oldest = notes.keys().next();
				if (oldest.done !== true) notes.delete(oldest.value);
			}
		},
		find: (byIdKey) => notes.get(byIdKey),
	};
}

interface TransportConfig {
	fetch: FetchLike;
	cache: Cache;
	logger: Logger;
	semaphore: Semaphore;
	tokens: TokenState;
	secrets: SecretScrubber;
	baseUrl: string;
	storefront: string;
	language: string | undefined;
	timeoutMs: number;
	retry: ResolvedRetry;
	ttl: ResolvedTtl;
	staleOnError: StaleOnError;
	onStale: ((event: StaleAnswerEvent) => unknown) | undefined;
	/** The one pause of the client after a throttle answer (429, 503); its `maxWaitMs` is
	 *  `retry.maxDelayMs`. */
	throttle: Throttle;
	/** Opens after consecutive requests that timed out or lost their connection. */
	breaker: StallBreaker;
	/** The client's queue bound of a request; `false`: none. */
	maxQueueMs: number | false;
}

/** The ONE request pipeline of a client: URL, token, throttle, stall breaker, slot, timeout,
 *  retries, the 401 lane, error mapping, cache and in-flight sharing. All state lives in the
 *  returned object; the parts are in the `transport-*` files. */
export function createTransport(config: TransportConfig): Transport {
	const { cache, logger, semaphore, tokens, ttl, throttle, breaker } = config;
	const targets = createTargetResolver(config);
	const answers = createAnswerReader(logger, config.secrets);
	const sender = createSender(config);
	const flights = createFlights();

	/**
	 * One request through the whole pipeline, repeats and the 401 renewal included. One slot
	 * per ATTEMPT: it is given back before a back-off or a renewal starts, and the repeat queues
	 * again (with its call's ticket, so in the call's place). A sleeping request must not hold
	 * up the others.
	 */
	async function execute(
		target: Target,
		request: Pick<TransportRequest, 'miss' | 'expect'>,
		call: CallPlace,
		flight?: Flight,
	): Promise<unknown> {
		const refuse = sender.refuser(target);
		let renewed = false;
		/** Set after a renewal: the repeat goes out with exactly the token it produced. */
		let nextToken: string | undefined;
		let attempt = 0;

		for (;;) {
			// Before the token and the queue: a request the client would refuse anyway costs
			// neither a supplier call nor a wait for its turn.
			breaker.check();
			throttle.admit(refuse);
			// Asked for BEFORE the slot: a supplier that is slow to answer, or never does, holds
			// up its own callers and not the queue behind them.
			const token = nextToken ?? (await tokens.current());
			nextToken = undefined;
			// From here on the attempt waits for its turn: that is what `maxQueueMs` bounds.
			const place = attemptPlace(call);
			const sent = await inSlot(
				semaphore,
				() => sender.sendInSlot(target, token, refuse, place),
				flight?.rank ?? call.rank,
				place,
				flight,
			);
			if (sent === null) continue;
			const { response } = sent;
			if (response.ok) return answers.okAnswer(target, response, request.expect);

			const retryAfterMs = retryAfterOf(response);
			const next = sender.verdict(response.status, attempt, renewed, retryAfterMs);
			if (next.kind === 'renew') {
				renewed = true;
				const fresh = await tokens.renew(sent.token, target.path);
				if (fresh !== null) {
					nextToken = fresh;
					continue;
				}
			} else if (next.kind === 'repeat' || next.kind === 'back-off') {
				const delayMs = sender.repeatDelay(target, response.status, attempt, next);
				attempt++;
				// A back-off sleeps here, outside the slot; a throttle answer's repeat waits in the
				// queue, where the pause holds everyone.
				if (next.kind === 'back-off') await sleep(delayMs);
				continue;
			}
			// Not repeated: a failed verdict, or a renewal that brought no other token.
			return answers.finalAnswer(target, response, request.miss, retryAfterMs);
		}
	}

	async function storedFresh(request: TransportRequest): Promise<CachePeek<unknown> | undefined> {
		const target = targets.resolve(request);
		const lifetime = lifetimeOf(request, ttl.notFoundMs);
		if (lifetime === null || request.options?.refresh === true) return undefined;
		return freshStored(cache, target, request, lifetime);
	}

	async function get(request: TransportRequest): Promise<unknown> {
		const target = targets.resolve(request);
		const call = placeOf(request.options, config.maxQueueMs);
		const lifetime = lifetimeOf(request, ttl.notFoundMs);
		if (lifetime === null) return deepFreeze(await execute(target, request, call));

		const explicitRefresh = request.options?.refresh === true;
		// Looked up first only where it may answer: a call's own lifetime, or a key in flight.
		const found =
			!explicitRefresh && (request.options?.cache !== undefined || flights.has(target.key))
				? await lookFirst(cache, target, request, lifetime)
				: { refresh: explicitRefresh };
		if ('answer' in found) return found.answer;
		const { refresh } = found;
		const flight = flights.join(target.key, call.rank);
		try {
			// Frozen on the way in and on the way out: an injected cache may hand back a copy.
			const value = await wrapWithStaleOnError<unknown>(
				cache,
				target.key,
				lifetime.ttlMs,
				// The flight's rank, not this reader's: whoever's fetcher the cache runs, it
				// fetches for all of them, in the place of the reader that started it.
				async () => deepFreeze(await execute(target, request, call, flight)),
				{
					refresh,
					persist: request.persist,
					ttlFor: (answer) => storedFor(logger, target, request, lifetime, answer),
					// By default a failure always surfaces: an outage must not be papered over
					// with an old answer the caller cannot tell from a fresh one. A refresh the
					// per-call lifetime forced is still a plain read for this rule.
					staleOnError:
						refresh && !explicitRefresh && config.staleOnError === 'reads'
							? 'reads-and-refresh'
							: config.staleOnError,
					maxStaleMs: ttl.maxStaleMs,
					provider: APPLE_MUSIC_PROVIDER,
					kind: request.kind,
					credentialed: true,
					isMiss: isEmptyList,
					onStale: config.onStale,
				},
			);
			return deepFreeze(value);
		} finally {
			flights.leave(target.key, flight);
		}
	}

	return {
		logger,
		baseUrl: config.baseUrl,
		ttl,
		storefrontOf: (options) => targets.storefrontOf(options),
		get,
		keyOf: (request) => targets.resolve(request).key,
		storedFresh,
		batches: createBatchIndex(),
	};
}
