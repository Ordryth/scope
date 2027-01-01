import { sql } from 'drizzle-orm';
import type { Database } from '@scope/db';
import { z } from 'zod';
import { sshTask } from '../services/ssh-workstations.js';
import { remotePool, type RemotePool } from './config.js';
import { HttpError } from './providers/contract.js';
import { sshMachine, sshMachineConfig } from './ssh-machines.js';

type Config = z.infer<typeof sshMachineConfig>;
type Task = z.infer<typeof sshTask>;
type Post = (path: string, payload: unknown) => Promise<unknown>;
const claim = z.object({ claimed: z.boolean() });

export async function initSshRecovery(db: Database) {
  await db.execute(sql`create table if not exists scope_runner_workstations
    (id uuid primary key, pool jsonb not null, config jsonb not null, task jsonb not null,
    deadline timestamptz not null, attempted_at timestamptz, failure text)`);
}

async function locked(db: Database, id: string, work: () => Promise<void>) {
  await db.transaction(async tx => {
    const [lock] = await tx.execute(sql`select pg_try_advisory_xact_lock(hashtextextended(${id}, 4)) as held`);
    if (lock?.held) await work();
  });
}

export async function syncSshWorkstation(db: Database, task: Task, pool: RemotePool, config: Config | undefined,
  hourlyMicros: number, post: Post) {
  await locked(db, task.id, async () => {
    const route = '/workstations/' + task.id;
    let [row] = await db.execute(sql`select * from scope_runner_workstations where id=${task.id}`);
    const stopping = task.status === 'stopping' || Date.parse(task.expiresAt) <= Date.now();
    if (!row) {
      if (stopping) {
        // With no ledger and no dispatch, there is nothing to clean up.
        if (!task.dispatchedAt) await post(route, { state: 'stopped' });
        return;
      }
      if (task.dispatchedAt) return;
      if (!config || config.provider !== task.provider || pool.provider !== task.provider || pool.region !== task.region ||
          pool.instanceType !== task.instanceType || pool.cards !== task.cards || pool.gpu !== task.gpuType ||
          pool.cards * hourlyMicros / 1e6 > task.hourlyUsd) {
        await post(route, { state: 'failed', error: 'The workstation no longer matches the paired runner.' });
        return;
      }
      // The ledger precedes the dispatch claim so a runner crash never loses cleanup coordinates.
      await db.execute(sql`insert into scope_runner_workstations (id,pool,config,task,deadline)
        values (${task.id},${JSON.stringify(pool)}::jsonb,${JSON.stringify(config)}::jsonb,${JSON.stringify(task)}::jsonb,${task.expiresAt})
        on conflict do nothing`);
      [row] = await db.execute(sql`select * from scope_runner_workstations where id=${task.id}`);
    }
    if (!row) return;
    const machine = sshMachine(remotePool.parse(row.pool), sshMachineConfig.parse(row.config), sshTask.parse(row.task));
    const fail = async (error: string) => {
      await db.execute(sql`update scope_runner_workstations set failure=${error} where id=${task.id}`);
    };
    const markDone = async (error: string | null) => {
      await post(route, error ? { state: 'failed', error } : { state: 'stopped' });
      await db.execute(sql`delete from scope_runner_workstations where id=${task.id}`);
    };
    const age = row.attempted_at ? Date.now() - new Date(String(row.attempted_at)).getTime() : Infinity;
    if (stopping || row.failure) {
      // A request may still be allocating even though the instance is currently missing.
      if (await machine.release() && age > 120_000) await markDone(typeof row.failure === 'string' ? row.failure : null);
      return;
    }
    if (!task.dispatchedAt && !claim.parse(await post(route, { state: 'claim' })).claimed) return;
    const observation = await machine.observe();
    if (observation.host) {
      await post(route, { state: 'running', host: observation.host });
      return;
    }
    if (observation.failed || (row.attempted_at && age > 20 * 60_000)) {
      await fail('The provider could not bring the SSH workstation online.');
      return;
    }
    if (!observation.present && (!row.attempted_at || machine.replay)) {
      if (!row.attempted_at) await db.execute(sql`update scope_runner_workstations set attempted_at=now() where id=${task.id}`);
      try {
        await machine.create();
      } catch (error) {
        if (error instanceof HttpError && [400, 401, 403, 404, 422].includes(error.status))
          await fail('The provider rejected the workstation. Check the image, subnet, quota and permissions.');
        else throw error;
      }
    }
  });
}

export async function expireSshWorkstations(db: Database, report: () => void) {
  const due = await db.execute(sql`select id, pool, config, task from scope_runner_workstations where deadline<=now() limit 32`);
  for (const row of due) {
    try {
      const task = sshTask.parse(row.task);
      await locked(db, task.id, async () => {
        const machine = sshMachine(remotePool.parse(row.pool), sshMachineConfig.parse(row.config), task);
        await machine.release();
      });
    } catch {
      report();
    }
  }
}
