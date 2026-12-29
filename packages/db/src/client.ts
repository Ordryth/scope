import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema.js';

/** Open a typed database client with readiness and shutdown helpers. */
export function createDatabase(url: string) {
  const client = postgres(url, { max: 10, connect_timeout: 3 });
  return {
    db: drizzle(client, { schema }),
    ping: async () => { await client`select 1`; },
    close: () => client.end({ timeout: 5 }),
  };
}

/** Typed Drizzle handle shared by application services. */
export type Database = ReturnType<typeof createDatabase>['db'];
