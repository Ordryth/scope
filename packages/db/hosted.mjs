import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';

const url = new URL('postgresql://' + process.env.PGHOST + ':5432/scope_workspace');
url.username = process.env.PGUSER;
url.password = process.env.PGPASSWORD;
url.searchParams.set('sslmode', 'verify-full');
process.env.DATABASE_URL = url.href;
delete process.env.PGPASSWORD;
const sql = postgres(url.href, { max: 1 });
try {
  await sql`select pg_advisory_lock(768227031)`;
  await migrate(drizzle(sql), {
    migrationsFolder: fileURLToPath(new URL('./src/migrations', import.meta.url)),
  });
} finally {
  await sql.end();
}
const entry =
  process.argv[2] === 'webhooks'
    ? '../../apps/worker/dist/hosted-webhooks.js'
    : '../../apps/api/dist/index.js';
await import(entry);
