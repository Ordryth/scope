import { sql } from 'drizzle-orm';
import type { Database } from '@scope/db';
import { remotePool, type RemotePool } from './config.js';
import { observe, release } from './executors.js';
import { runSpec, type RunSpec } from './launcher.js';

export async function initDesktopRecovery(db: Database) {
  await db.execute(sql`create table if not exists scope_runner_desktops
    (id uuid primary key, pool jsonb not null, spec jsonb not null, deadline timestamptz not null, remote_id text)`);
}
export async function rememberDesktop(db: Database, pool: RemotePool, spec: RunSpec, deadline: string) {
  // Persist the private pool identity before a cloud call, including when the API is offline.
  // Recovery only needs the resource name, pool and deadline. Keep viewer secrets out of this ledger.
  await db.execute(sql`insert into scope_runner_desktops (id,pool,spec,deadline)
    values (${spec.id},${JSON.stringify(pool)}::jsonb,${JSON.stringify({ ...spec, env: {} })}::jsonb,${deadline}) on conflict do nothing`);
  const [existing] = await db.execute(
    sql`select pool,remote_id from scope_runner_desktops where id=${spec.id}`,
  );
  return {
    pool: remotePool.parse(existing!.pool),
    remoteId: typeof existing!.remote_id === 'string' ? existing!.remote_id : null,
  };
}
export async function saveRemoteId(db: Database, id: string, remoteId: string) {
  await db.execute(sql`update scope_runner_desktops set remote_id=${remoteId} where id=${id}`);
}
export async function forgetDesktop(db: Database, id: string) {
  await db.execute(sql`delete from scope_runner_desktops where id=${id}`);
}
export async function expireLocalDesktops(db: Database, report: () => void) {
  const due = await db.execute(
    sql`select id,pool,spec,remote_id,deadline from scope_runner_desktops where deadline<=now() order by deadline limit 32`,
  );
  for (const row of due)
    try {
      const pool = remotePool.parse(row.pool),
        spec = runSpec.parse(row.spec);
      const state = await observe(pool, spec, typeof row.remote_id === 'string' ? row.remote_id : null, true);
      if (!state.deleting && (state.state !== 'missing' || pool.provider === 'azure'))
        await release(pool, spec, state.id ?? (typeof row.remote_id === 'string' ? row.remote_id : null));
      if (state.state === 'missing' && Date.now() - new Date(String(row.deadline)).getTime() > 300000)
        await forgetDesktop(db, spec.id);
    } catch {
      report();
    }
}
