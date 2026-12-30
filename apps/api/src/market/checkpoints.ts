import type { S3Client } from '@aws-sdk/client-s3';
import { jobProvider } from '../services/connections.js';
import { asc, eq, lte } from 'drizzle-orm';
import { jobPlans, jobs, spotAttempts, type CheckpointStore, type Database } from '@scope/db';
import { checkpointObjects, removeCheckpoint, checkpointReadUrl } from './artifacts.js';

type Reader = Pick<Database, 'select'>;
export async function checkpoints(db: Reader, org: string, id: string, client?: S3Client) {
  const attempts = await db.select().from(spotAttempts).where(eq(spotAttempts.jobId, id));
  const lists = await Promise.all(
    attempts
      .filter((a) => a.spot)
      .map(async (a) => {
        const prefix = ['checkpoints', org, id, a.id, ''].join('/');
        return (await checkpointObjects(a.store, prefix, client)).flatMap((key) => {
          const m = /^checkpoint-(\d{13})\.tar\.gz$/.exec(key.slice(prefix.length));
          return m ? [{ key, store: a.store, ordinal: a.ordinal, stamp: Number(m[1]) }] : [];
        });
      }),
  );
  return lists.flat().sort((a, b) => b.ordinal - a.ordinal || b.stamp - a.stamp);
}
export async function resumePoint(db: Reader, org: string, id: string, client?: S3Client) {
  const [latest] = await checkpoints(db, org, id, client);
  return latest ? { key: latest.key, url: await checkpointReadUrl(latest.store, latest.key, client) } : undefined;
}
export async function pruneCheckpoints(db: Database) {
  const plans = await db
    .select({ id: jobPlans.jobId })
    .from(jobPlans)
    .where(lte(jobPlans.sweepAt, new Date()))
    .orderBy(asc(jobPlans.sweepAt))
    .limit(20);
  for (const { id } of plans) {
    await db
      .transaction(async (tx) => {
        const [p] = await tx
          .select()
          .from(jobPlans)
          .where(eq(jobPlans.jobId, id))
          .for('update', { skipLocked: true });
        if (!p?.sweepAt || p.sweepAt > new Date()) return;
        const [j] = await tx.select().from(jobs).where(eq(jobs.id, id));
        if (!j) return;
        const customer = j.connectionId ? await jobProvider(tx, j) : undefined;
        try {
          const list = await checkpoints(tx, j.orgId, id, customer?.s3);
          for (const old of list.slice(3)) await removeCheckpoint(old.store, old.key, customer?.s3);
        } finally { customer?.close(); }
        await tx
          .update(jobPlans)
          .set({
            sweepAt: ['completed', 'failed', 'cancelled'].includes(j.status)
              ? null
              : new Date(Date.now() + 30000),
          })
          .where(eq(jobPlans.jobId, id));
      })
      .catch(async (err) => {
        await db
          .update(jobPlans)
          .set({ sweepAt: new Date(Date.now() + 60000) })
          .where(eq(jobPlans.jobId, id));
        throw err;
      });
  }
}
export type WorkerCheckpoint = {
  provider: string;
  store: CheckpointStore;
  prefix: string;
  interval: number;
  spot: boolean;
  resume?: string;
  resumeKey?: string;
};
