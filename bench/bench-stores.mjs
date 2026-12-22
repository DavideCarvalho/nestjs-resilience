#!/usr/bin/env node
/**
 * Cost of a circuit breaker call on every store. Runs against BUILT roots, so the same script
 * measures a baseline checkout and a branch.
 *
 *   docker run -d --rm -e POSTGRES_PASSWORD=p -p 5432:5432 postgres:16-alpine \
 *     -c shared_preload_libraries=pg_stat_statements
 *   docker run -d --rm -p 6379:6379 redis:7-alpine
 *   PG_URL=postgres://postgres:p@127.0.0.1/postgres REDIS_URL=redis://127.0.0.1 \
 *     node bench/bench-stores.mjs --base <root> --branch <root> [--rounds 5] [--calls 200]
 *
 * Use a dedicated Postgres and Redis: commands are counted on the server (pg_stat_statements,
 * INFO commandstats), so other traffic would be counted too. PRISMA_CLIENT is the directory of a
 * client generated for Prisma 5/6; without it the Prisma store is skipped. SQLite runs on a real
 * file in the working directory's disk (`--sqlite <dir>` to choose).
 *
 * Every round starts one fresh process per root, in alternating order.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : process.argv[at + 1];
};
const calls = Number(arg('calls', 200));
const sqliteDir = resolve(arg('sqlite', '.'));

if (arg('child')) {
  console.log(`@@${JSON.stringify(await measure(resolve(arg('child'))))}`);
  process.exit(0);
}
const roots = { base: resolve(arg('base', '.')), branch: resolve(arg('branch', '.')) };
const samples = { base: [], branch: [] };
for (let round = 0; round < Number(arg('rounds', 5)); round++) {
  for (const side of round % 2 === 0 ? ['base', 'branch'] : ['branch', 'base']) {
    const args = ['--child', roots[side], '--calls', String(calls), '--sqlite', sqliteDir];
    const out = execFileSync(process.execPath, [fileURLToPath(import.meta.url), ...args], {
      encoding: 'utf8',
    });
    samples[side].push(JSON.parse(out.slice(out.lastIndexOf('@@') + 2)));
  }
}
report(samples);

async function measure(root) {
  const from = (pkg) => createRequire(join(root, 'packages', pkg, 'package.json'));
  const store = (pkg, name) => from(pkg)(join(root, 'packages', pkg, 'dist/index.cjs'))[name];
  const { FakeClock } = from('store-typeorm')('@dudousxd/nestjs-resilience');
  const clock = new FakeClock();
  clock.advance(1_700_000_000_000);

  const { DataSource } = from('store-typeorm')('typeorm');
  const ds = new DataSource({ type: 'postgres', url: process.env.PG_URL, extra: { max: 10 } });
  await ds.initialize();
  await ds.query('CREATE EXTENSION IF NOT EXISTS pg_stat_statements');
  const pgCount = async () => {
    const sql = `SELECT coalesce(sum(calls), 0) AS n FROM pg_stat_statements
      WHERE query NOT LIKE '%pg_stat_statements%'`;
    return Number((await ds.query(sql))[0].n);
  };

  const { MikroORM } = await import(
    pathToFileURL(from('store-mikro-orm').resolve('@mikro-orm/postgresql')).href
  );
  const orm = await MikroORM.init({
    clientUrl: process.env.PG_URL,
    entities: [],
    discovery: { warnWhenNoEntities: false },
    pool: { max: 10 },
  });

  const Redis = from('store-redis')('ioredis');
  const redis = new (Redis.default ?? Redis)(process.env.REDIS_URL);
  const redisCount = async () => {
    const text = await redis.info('commandstats');
    let total = 0;
    for (const [, name, n] of text.matchAll(/cmdstat_(\S+?):calls=(\d+)/g)) {
      if (!/^(info|client|hello|script|evalsha_ro|ping)/.test(name)) total += Number(n);
    }
    return total;
  };

  const Database = from('store-drizzle')('better-sqlite3');
  const { drizzle } = from('store-drizzle')('drizzle-orm/better-sqlite3');
  const schema = from('store-drizzle')(join(root, 'packages/store-drizzle/dist/index.cjs'));
  const dir = mkdtempSync(join(sqliteDir, '.bench-sqlite-'));
  let statements = 0;
  const sqlite = new Database(join(dir, 'bench.db'), { verbose: () => statements++ });
  sqlite.exec(schema.CIRCUITS_DDL);

  const pg = { count: pgCount };
  const engines = {
    'TypeORM (Postgres)': {
      ...pg,
      store: new (store('store-typeorm', 'TypeOrmResilienceStore'))(ds, { clock }),
    },
    'MikroORM (Postgres)': {
      ...pg,
      store: new (store('store-mikro-orm', 'MikroOrmResilienceStore'))(orm, { clock }),
    },
    Redis: {
      count: redisCount,
      store: new (store('store-redis', 'RedisResilienceStore'))(redis, {
        clock,
        keyPrefix: `b${process.pid}:`,
      }),
    },
    'Drizzle (SQLite file)': {
      count: async () => statements,
      store: new schema.DrizzleResilienceStore(
        drizzle(sqlite, { schema: schema.resilienceSchema }),
        { clock },
      ),
    },
  };
  if (process.env.PRISMA_CLIENT) {
    const { PrismaClient } = createRequire(import.meta.url)(process.env.PRISMA_CLIENT);
    const url = `${process.env.PG_URL}?connection_limit=10`;
    const prisma = new PrismaClient({ datasources: { db: { url } } });
    engines['Prisma (Postgres)'] = {
      ...pg,
      store: new (store('store-prisma', 'PrismaResilienceStore'))(prisma, { clock }),
    };
  }
  await engines['TypeORM (Postgres)'].store.ensureSchema();

  const out = {};
  for (const [engine, { store: s, count }] of Object.entries(engines)) {
    const run = process.pid;
    const never = { threshold: 1e9, cooldownMs: 1000 };
    const once = { threshold: 1, cooldownMs: 1000 };
    const call = async (key, cfg, ok) => {
      const admission = await s.admit(key, cfg);
      if (admission.allow) await s.record(key, cfg, ok, admission.probe);
    };
    await s.record(`${run}:open`, once, false, false);
    const scenarios = {
      'healthy call': () => call(`${run}:healthy`, never, true),
      'failing call': () => call(`${run}:failing`, never, false),
      'open, call rejected': () => call(`${run}:open`, once, true),
      // Cooldown over, one probe is let through and fails, so the circuit opens again.
      'half-open probe that fails': () => {
        clock.advance(1000);
        return call(`${run}:probe`, once, false);
      },
    };
    await s.record(`${run}:probe`, once, false, false);
    for (const [name, fn] of Object.entries(scenarios)) {
      if (name.startsWith('open,')) await s.record(`${run}:open`, once, false, true);
      for (let i = 0; i < 20; i++) await fn();
      const before = await count();
      const at = performance.now();
      for (let i = 0; i < calls; i++) await fn();
      const ms = (performance.now() - at) / calls;
      out[`${engine} | ${name}`] = { commands: ((await count()) - before) / calls, ms };
    }
    // Many callers failing on one key at once: the row lock is what they wait for.
    const burst = () =>
      Promise.all(Array.from({ length: 40 }, () => s.record(`${run}:hot`, never, false, false)));
    await burst();
    const before = await count();
    const at = performance.now();
    for (let i = 0; i < 5; i++) await burst();
    const ms = (performance.now() - at) / 5;
    out[`${engine} | 40 failures recorded at once, one key`] = {
      commands: ((await count()) - before) / 5,
      ms,
    };
  }
  sqlite.close();
  rmSync(dir, { recursive: true });
  return out;
}

function report({ base, branch }) {
  const sorted = (runs, name, field) => runs.map((r) => r[name][field]).sort((a, b) => a - b);
  const mid = (values) => values[Math.floor(values.length / 2)];
  const show = (v) => `${mid(v).toFixed(2)} [${v[0].toFixed(2)}-${v.at(-1).toFixed(2)}]`;
  const delta = (a, b) => `${((b / a - 1) * 100).toFixed(0)}%`;
  console.log(
    '| Store | Scenario | commands, base | commands, branch | time ms, base | time ms, branch | time |',
  );
  console.log('| --- | --- | ---: | ---: | ---: | ---: | ---: |');
  for (const name of Object.keys(base[0])) {
    const [a, b] = [base, branch].map((runs) => mid(sorted(runs, name, 'commands')));
    const [ta, tb] = [base, branch].map((runs) => sorted(runs, name, 'ms'));
    console.log(
      `| ${name} | ${Number(a.toFixed(2))} | ${Number(b.toFixed(2))} | ${show(ta)} | ${show(tb)} | ${delta(mid(ta), mid(tb))} |`,
    );
  }
}
