import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { and, asc, eq, lt, lte } from 'drizzle-orm';
import { jobs, webhookOutbox, type Database } from '@scope/db';

/** POST to the validated address, preserving TLS hostname verification and disabling redirects. */
export async function postResult(target: string, jobId: string, payload: string, localOrigin?: string) {
  const url = new URL(target);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Unsupported webhook URL');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const [resolved] = await lookup(host, { all: true });
  if (!resolved) throw new Error('Webhook hostname has no addresses');
  const range = ipaddr.process(resolved.address).range();
  if (range !== 'unicast' && !(range === 'loopback' && url.origin === localOrigin)) throw new Error('Webhook address is not permitted');
  const secure = url.protocol === 'https:';
  await new Promise<void>((resolve, reject) => {
    const req = (secure ? https : http).request({
      hostname: resolved.address, family: resolved.family, port: url.port || undefined,
      servername: isIP(host) ? undefined : host, method: 'POST', path: url.pathname + url.search,
      agent: false, signal: AbortSignal.timeout(5000),
      headers: { host: url.host, 'content-type': 'application/json', 'idempotency-key': 'job_' + jobId },
    }, res => {
      const status = res.statusCode ?? 0;
      res.destroy();
      if (status >= 200 && status < 300) resolve();
      else reject(new Error(`Webhook returned HTTP ${status}`));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

/** Deliver due notifications with row locking and at-least-once delivery. */
export async function deliverWebhooks(db: Database, localOrigin?: string) {
  for (let n = 0; n < 10; n++) {
    const delivered = await db.transaction(async tx => {
      const [entry] = await tx.select().from(webhookOutbox)
        .where(and(lte(webhookOutbox.nextAt, new Date()), lt(webhookOutbox.attempts, 8)))
        .orderBy(asc(webhookOutbox.nextAt)).limit(1).for('update', { skipLocked: true });
      if (!entry) return false;
      const [job] = await tx.select().from(jobs).where(eq(jobs.id, entry.jobId));
      const key = eq(webhookOutbox.jobId, entry.jobId);
      try {
        if (job?.webhookUrl) await postResult(job.webhookUrl, job.id, JSON.stringify({
          id: 'job_' + job.id, status: job.status, output: job.output, outputUrl: job.outputUrl,
          error: job.error, cost: job.costBreakdown, completedAt: job.completedAt,
        }), localOrigin);
        await tx.delete(webhookOutbox).where(key);
        console.info('Webhook delivered', entry.jobId);
      } catch (error) {
        await tx.update(webhookOutbox).set({ attempts: entry.attempts + 1,
          nextAt: new Date(Date.now() + 5000 * 2 ** entry.attempts) }).where(key);
        console.warn('Webhook delivery failed', entry.jobId, entry.attempts + 1, error instanceof Error ? error.name : 'Error');
      }
      return true;
    });
    if (!delivered) break;
  }
}
