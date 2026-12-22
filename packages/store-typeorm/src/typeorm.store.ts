import type { SqlDriver, SqlResilienceStoreOptions } from '@dudousxd/nestjs-resilience';
import { SqlResilienceStore } from '@dudousxd/nestjs-resilience';
import type { DataSource } from 'typeorm';

export type TypeOrmResilienceStoreOptions = SqlResilienceStoreOptions;

/** Postgres-backed ResilienceStore using a TypeORM `DataSource` for transactions and queries. */
export class TypeOrmResilienceStore extends SqlResilienceStore {
  constructor(ds: DataSource, opts: TypeOrmResilienceStoreOptions = {}) {
    super(typeOrmDriver(ds), opts);
  }
}

function typeOrmDriver(ds: DataSource): SqlDriver {
  return {
    placeholders: 'numbered',
    transaction: (body) =>
      ds.transaction((em) =>
        body({
          run: async (sql, params) => {
            await em.query(sql, params);
          },
          all: (sql, params) => em.query(sql, params) as Promise<unknown[]>,
        }),
      ),
    read: (sql, params) => ds.query(sql, params) as Promise<unknown[]>,
    run: async (sql, params) => {
      await ds.query(sql, params);
    },
    returning: async (sql, params) => {
      // TypeORM answers `[rows, affected]` for an UPDATE and plain rows for an INSERT.
      const result = (await ds.query(sql, params)) as unknown[];
      return Array.isArray(result[0]) ? (result[0] as unknown[]) : result;
    },
    exec: async (sql) => {
      await ds.query(sql);
    },
  };
}
