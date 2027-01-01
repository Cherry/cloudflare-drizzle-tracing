import * as legacyCore from 'drizzle-orm/mysql-core';
import { drizzle as legacyProxy } from 'drizzle-orm/mysql-proxy';
import { drizzle as legacyMySql2 } from 'drizzle-orm/mysql2';
import * as core from 'drizzle-orm-v1/mysql-core';
import { drizzle as proxy } from 'drizzle-orm-v1/mysql-proxy';
import { drizzle as mySql2 } from 'drizzle-orm-v1/mysql2';
import { describe, expect, it } from 'vitest';

import { instrumentDrizzle } from '../src';
import { createTracer } from './helpers';

import type { Connection } from 'mysql2/promise';

const versions = [
	{ version: '0.x', core: legacyCore, connect: legacyProxy, connectMySql2: (client: Connection) => legacyMySql2({ client }), collection: 'users' },
	{ version: '1.x', core, connect: proxy, connectMySql2: (client: Connection) => mySql2({ client }), collection: undefined },
] as const;

describe.each(versions)('mysql (drizzle $version)', ({ core, connect, connectMySql2, collection }) => {
	const users = core.mysqlTable('users', {
		id: core.int().primaryKey().autoincrement(),
		email: core.varchar({ length: 255 }).notNull(),
	});

	it('traces queries with the mysql system name', async () => {
		const { tracer, spans } = createTracer();
		const db = instrumentDrizzle(connect(async () => {
			return { rows: [[1, 'a@example.com']] };
		}), { tracer });
		await db.select().from(users);

		expect(spans).toHaveLength(1);
		expect(spans[0]).toMatchObject({
			name: 'drizzle.execute',
			attributes: { 'db.system.name': 'mysql', 'db.operation.name': 'SELECT', 'db.response.returned_rows': 1 },
		});
		expect(spans[0].attributes['db.collection.name']).toBe(collection);
	});

	it('uses the driver error code as the error type', async () => {
		const { tracer, spans } = createTracer();
		const db = instrumentDrizzle(connect(async () => {
			throw Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY' });
		}), { tracer });
		await expect(db.insert(users).values({ email: 'a@example.com' })).rejects.toThrow();

		expect(spans[0]).toMatchObject({ status: 'error', attributes: { 'error.type': 'ER_DUP_ENTRY' } });
	});

	// Shapes as returned by mysql2 against MySQL 8: rows and their fields for reads, a header and no fields for writes
	it.each([
		{ kind: 'several rows', result: [[{ id: 1 }, { id: 2 }, { id: 3 }], [{ name: 'id', columnType: 3 }]], rows: 3 },
		{ kind: 'no rows', result: [[], [{ name: 'id', columnType: 3 }]], rows: 0 },
		{ kind: 'a write', result: [{ affectedRows: 3, insertId: 1 }, undefined], rows: undefined },
	])('counts the rows of a raw mysql2 query returning $kind', async ({ result, rows }) => {
		const { tracer, spans } = createTracer();
		const client = { query: async () => result } as unknown as Connection;
		await instrumentDrizzle(connectMySql2(client), { tracer }).execute('query');
		expect(spans[0].attributes['db.response.returned_rows']).toBe(rows);
	});
});
