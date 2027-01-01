import {
	createConfig,
	instrumentQueries,
	isEffectSession,
	runInSpan,
	unwrapError,
} from './core.js';

import type {
	Config,
	DrizzleTracingOptions,
	Method,
	Session,
} from './core.js';

export type { DrizzleTracingOptions } from './core.js';
export type { AttributeValue, SpanLike, TracerLike } from './tracer.js';

// Set while a driver opens a transaction, which is synchronous up to any call it makes to another transaction method
let openingTransaction = false;

function instrumentSession(config: Config, session: Session | undefined) {
	if (!instrumentQueries(config, session)) {
		return;
	}

	// Each transaction and savepoint gets a fresh session, so instrument every level as Drizzle creates it
	function wrapTransaction(owner: Session, operation: string) {
		const transaction = owner.transaction;
		if (typeof transaction !== 'function') {
			return;
		}
		owner.transaction = function(this: Session, callback: Method, ...rest: unknown[]) {
			// Drivers like durable-sqlite open savepoints through session.transaction, which already has a span by then
			if (openingTransaction) {
				return transaction.call(this, callback, ...rest);
			}
			return runInSpan(
				config,
				'drizzle.transaction',
				() => {
					return { 'db.operation.name': operation };
				},
				() => {
					openingTransaction = true;
					try {
						return transaction.call(this, (tx: Session) => {
							// Sync drivers get here before transaction() returns, and the callback may open transactions of its own
							openingTransaction = false;
							instrumentSession(config, tx.session as Session | undefined);
							wrapTransaction(tx, 'SAVEPOINT');
							return callback(tx);
						}, ...rest);
					} finally {
						openingTransaction = false;
					}
				},
			);
		};
	}

	wrapTransaction(session as Session, 'TRANSACTION');
}

/**
 * Adds Cloudflare Workers tracing spans to every query, transaction and batch run through a Drizzle instance.
 * Works with any Promise-based Drizzle driver since it hooks the dialect-agnostic session layer. Mutates and returns `db`.
 * For Drizzle's Effect drivers, use `instrumentEffectDrizzle` from `cloudflare-drizzle-tracing/effect`.
 */
export function instrumentDrizzle<TDatabase extends object>(db: TDatabase, options: DrizzleTracingOptions = {}): TDatabase {
	const session = (db as Session).session as Session | undefined;
	// Effect queries only build an Effect when called, so spans opened here would end before the query runs
	if (isEffectSession(session)) {
		throw new TypeError('cloudflare-drizzle-tracing: this is an Effect Drizzle database, use instrumentEffectDrizzle from cloudflare-drizzle-tracing/effect instead');
	}
	instrumentSession(createConfig((db as Session).dialect, options, { runInSpan, driverError: unwrapError }), session);
	return db;
}
