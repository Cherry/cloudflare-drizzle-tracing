# cloudflare-drizzle-tracing

[![npm version](https://img.shields.io/npm/v/cloudflare-drizzle-tracing)](https://www.npmjs.com/package/cloudflare-drizzle-tracing)
[![CI](https://github.com/Cherry/cloudflare-drizzle-tracing/actions/workflows/workflow.yml/badge.svg?branch=main)](https://github.com/Cherry/cloudflare-drizzle-tracing/actions/workflows/workflow.yml)
[![license](https://img.shields.io/npm/l/cloudflare-drizzle-tracing)](./LICENSE)

Adds a [Cloudflare Workers tracing](https://developers.cloudflare.com/workers/observability/traces/) span to every query, transaction, and batch you run through [Drizzle ORM](https://orm.drizzle.team). It works with any Drizzle driver.

> [!NOTE]
> **Heads-up:** this project was primarily AI-authored. The library, tests, tooling, and this README were written by AI coding agents in interactive sessions, with a human operator directing the work, reviewing output, and validating it in local workerd and real applications. Read the code before trusting it in production.

## Why

Workers tracing automatically instruments D1, KV, `fetch()`, and more. For [Hyperdrive](https://developers.cloudflare.com/hyperdrive/) and TCP sockets, it shows the connection opening but not the queries sent over it. If you query Postgres or MySQL through `postgres`, `pg`, or `mysql2`, those queries are invisible in your traces. With this package installed, they look like this:

![A Cloudflare Workers trace showing Drizzle query, transaction, and savepoint spans over Hyperdrive, with a failed insert highlighted in red](https://raw.githubusercontent.com/Cherry/cloudflare-drizzle-tracing/main/docs/trace.png)

On D1, the runtime's own `d1_*` spans nest under the matching Drizzle span, so you can see which query produced them.

### You may not need this forever

Drizzle already contains OpenTelemetry spans, but they're [switched off](https://github.com/drizzle-team/drizzle-orm/blob/main/drizzle-orm/src/tracing.ts), and Workers doesn't support the OpenTelemetry API yet. That support is on Cloudflare's [roadmap](https://blog.cloudflare.com/cloudflare-tracing/). Once both happen, Drizzle's own spans should replace this package.

To make that switch easy, this package uses Drizzle's names wherever Drizzle has one: the `drizzle.execute` span and the `drizzle.query.text` and `drizzle.query.params` attributes. Queries and dashboards built on those should keep working. Drizzle also adds spans this package doesn't, such as `drizzle.operation` and `drizzle.driver.execute`. Everything else follows the [OpenTelemetry database conventions](https://opentelemetry.io/docs/specs/semconv/database/), the same as Cloudflare's own D1 and KV spans.

## Usage

```sh
npm install cloudflare-drizzle-tracing
```

```ts
import { instrumentDrizzle } from 'cloudflare-drizzle-tracing';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

const db = instrumentDrizzle(drizzle(postgres(env.HYPERDRIVE.connectionString)));
```

Then turn on traces in your Wrangler config:

```toml
[observability.traces]
enabled = true
```

`instrumentDrizzle` returns the same `db` with the same types, so nothing else in your code changes.

### Options

```ts
instrumentDrizzle(db, {
	attributes: { 'db.namespace': 'app' }, // added to every span
	captureQueryText: true, // parameterized SQL as drizzle.query.text (default true)
	captureParameters: false, // bound values as a JSON array in drizzle.query.params (default false, they often hold PII)
	dbSystem: 'postgresql', // overrides the db.system.name detected from the dialect
	tracer: ctx.tracing, // defaults to `tracing` from cloudflare:workers
});
```

### Read replicas

Drizzle's `withReplicas` sends reads straight to the replicas, so instrument each database before combining them. Instrumenting the combined `db` only traces the primary:

```ts
const db = withReplicas(instrumentDrizzle(primary), [instrumentDrizzle(replica)]);
```

### Effect drivers

Drizzle 1.0's [Effect drivers](https://orm.drizzle.team/docs/connect-effect-postgres), such as `drizzle-orm/effect-postgres` and `drizzle-orm/effect-d1`, return lazy Effects instead of Promises. Import from the `/effect` entry point for these, so each span covers the query's execution rather than the moment its Effect was built:

```ts
import { instrumentEffectDrizzle } from 'cloudflare-drizzle-tracing/effect';
import * as PgDrizzle from 'drizzle-orm/effect-postgres';

const db = instrumentEffectDrizzle(yield* PgDrizzle.makeWithDefaults());
```

It takes the same options and produces the same spans. `instrumentDrizzle` throws if you pass it an Effect database, so you can't pick the wrong one by accident.

The `/effect` entry point needs `effect` 4, the same as Drizzle `1.0.0-rc.5` and later.

## What you get

| Span | Attributes |
| --- | --- |
| `drizzle.execute`, one per query | `drizzle.query.text`, `drizzle.query.params`, `db.system.name`, `db.operation.name` (`SELECT`, `INSERT`, ...), `db.collection.name`, `db.response.returned_rows` |
| `drizzle.transaction` | `db.operation.name` (`TRANSACTION` or `SAVEPOINT`) |
| `drizzle.batch`, plus `drizzle.pipeline` and `drizzle.parallel` on `drizzle-orm/postgres` | `db.operation.name` (`BATCH`), `db.operation.batch.size` |
| `drizzle.bulkInsert`, `drizzle.bulkUpdate` on `drizzle-orm/postgres` | `db.operation.name` (`INSERT` or `UPDATE`), `db.collection.name` |

`db.collection.name` on `drizzle.execute` spans needs Drizzle 0.45. Drizzle `1.0.0-rc.5` and later no longer tell the session which tables a query uses, and this package doesn't guess them from the SQL.

Every span also carries `otel.scope.name` and `otel.scope.version`, so you can tell which version of this package produced it. A failed query records the driver's error code as `error.type` (for example, Postgres `23505` or MySQL `ER_DUP_ENTRY`) and sets an error status. `pipeline` and `parallel` resolve even when some of their queries fail, so their span records the first failure.

Rows streamed with the MySQL and SingleStore drivers' `.iterator()` are not traced.

Outside workerd, for example in a Node test suite, the package does nothing and queries run as usual.

## Compatibility

- Drizzle ORM 0.45+ and 1.0 prereleases, tested against `0.45.4` and `1.0.0-rc.6`.
- Any driver. The tests cover postgres.js, PGlite, mysql2, D1, Durable Objects SQLite, sql.js, `drizzle-orm/postgres`, and the MySQL and SQLite proxy drivers, plus the Effect PGlite, D1, and `drizzle-orm/postgres` drivers through `cloudflare-drizzle-tracing/effect`.
- Workers tracing features added on 2026-09-25 (`setAttributes`, `recordException`) are used when the runtime has them. Older runtimes still get spans.

## How it works

Every Drizzle driver runs queries through the same internal session methods. This package wraps them on your `db` instance and opens each span with `tracing.enterSpan()`. Nesting therefore follows the runtime's async context, which is how transactions, savepoints, and the runtime's own spans end up in the right place.

## Development

```sh
npm test
npm run lint
npm run check-types
```

`npm test` runs the Node suites and a workerd suite through [`@cloudflare/vitest-plugin`](https://developers.cloudflare.com/workers/testing/vitest-integration/). To also run the Postgres-over-TCP tests, point them at a disposable database:

```sh
docker run -d --name cloudflare-drizzle-tracing-pg -e POSTGRES_PASSWORD=test -p 15433:5432 postgres:17-alpine
TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:15433/postgres npm test
```

## License

[MIT](LICENSE)
