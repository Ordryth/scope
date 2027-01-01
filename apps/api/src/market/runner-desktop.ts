import type { Database } from '@scope/db';
import { rememberDesktop, saveRemoteId, forgetDesktop } from './desktop-recovery.js';
import { z } from 'zod';
import { desktopTask } from '../services/desktop-runner.js';
import { officialDesktopImage, type desktopConfig } from '@scope/desktop';
import { observe, launch, release } from './executors.js';
import { HttpError } from './providers/contract.js';
import type { RemotePool } from './config.js';

type Post = (path: string, body: unknown) => Promise<unknown>;
export async function syncDesktop(
  db: Database,
  task: z.infer<typeof desktopTask>,
  pool: RemotePool,
  config: z.infer<typeof desktopConfig> | undefined,
  hourlyMicros: number,
  origin: string,
  post: Post,
) {
  const path = '/desktops/' + task.id;
  const update = async (state: string, remoteId?: string, error?: string) => {
    if (remoteId) await saveRemoteId(db, task.id, remoteId);
    const response = await post(path, { state, remoteId, error });
    if (state === 'stopped' || state === 'failed') await forgetDesktop(db, task.id);
    return response;
  };
  const seconds = Math.ceil((Date.parse(task.expiresAt) - Date.now()) / 1000);
  const s = {
    id: task.id,
    org: task.org,
    image: task.image,
    cards: task.cards,
    gpu: task.gpu,
    env: task.env,
    timeout: Math.max(1, seconds),
  };
  const saved = await rememberDesktop(db, pool, s, task.expiresAt);
  pool = saved.pool;
  const known = task.remoteId ?? saved.remoteId;
  const observation = await observe(pool, s, known, true);
  const id = observation.id ?? known ?? undefined;
  const stopping =
    task.status === 'stopping' || seconds <= 0 || ['failed', 'completed'].includes(observation.state);
  if (stopping) {
    if (observation.state !== 'missing') {
      if (!observation.deleting) await release(pool, s, id);
      await update(
        'stopping',
        id,
        observation.state === 'failed' && task.status !== 'stopping'
          ? 'Provider reported a failed desktop.'
          : undefined,
      );
      return;
    }
    // Azure can create its job before its task. Delete the deterministic job as well.
    if (pool.provider === 'azure') await release(pool, s, id);
    if (
      pool.provider === 'lambda' &&
      !id &&
      task.dispatchedAt &&
      Date.now() - Date.parse(task.dispatchedAt) < 120000
    )
      return;
    await update('stopped', id);
    return;
  }
  if (observation.state !== 'missing') {
    if (id !== task.remoteId || task.status === 'provisioning') await update('starting', id);
    return;
  }
  if (known) {
    if (task.dispatchedAt && Date.now() - Date.parse(task.dispatchedAt) < 120000) return;
    await update('stopping', id, 'The provider no longer reports this desktop.');
    return;
  }
  const template = task.templateId as keyof NonNullable<typeof config>['images'];
  const matches =
    (config?.images[template] === s.image || officialDesktopImage.test(s.image)) &&
    pool.provider !== 'runpod' &&
    pool.gpu === s.gpu &&
    pool.cards === s.cards &&
    pool.instanceType === task.instanceType &&
    (hourlyMicros * pool.cards) / 1e6 <= task.hourlyUsd &&
    s.env.SCOPE_DESKTOP_SIGNAL === new URL('/v1/desktop/sessions/' + s.id + '/signal', origin).href;
  if (!matches || !config) {
    await update('stopping', undefined, 'The configured desktop image, machine or quote changed.');
    return;
  }
  if (task.status === 'pending') {
    if (!z.object({ claimed: z.boolean() }).parse(await update('claim')).claimed) return;
  } else if (pool.provider === 'lambda') {
    // Lambda launch has no idempotency token. Rediscover by session name after any ambiguous response.
    return;
  }
  try {
    const remote = await launch(
      pool,
      s,
      { archive: '', receipt: '', blob: false },
      { diskGb: config.diskGb },
    );
    await update('starting', remote);
  } catch (e) {
    if (e instanceof HttpError && [400, 401, 403, 422].includes(e.status))
      await update('stopping', undefined, 'Provider rejected the selected desktop.');
    else throw e;
  }
}
