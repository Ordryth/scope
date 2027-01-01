import type { RemotePool } from './config.js';
import type { RunSpec, Upload } from './launcher.js';
import { azureExecutor } from './providers/azure.js';
import { coreweaveExecutor } from './providers/coreweave.js';
import { gcpExecutor } from './providers/gcp.js';
import { lambdaExecutor } from './providers/lambda.js';
import { HttpError, resourceName, type DesktopOptions, type Executor, type Observation } from './providers/contract.js';
import { runpodExecutor } from './providers/runpod.js';

function executor(pool: RemotePool): Executor {
  switch (pool.provider) {
    case 'gcp': return gcpExecutor(pool);
    case 'azure': return azureExecutor(pool);
    case 'coreweave': return coreweaveExecutor(pool);
    case 'lambda': return lambdaExecutor(pool);
    case 'runpod': return runpodExecutor(pool);
  }
}

export async function launch(pool: RemotePool, s: RunSpec, upload: Upload, desktop?: DesktopOptions) {
  try {
    return await executor(pool).launch(s, upload, desktop);
  } catch (e) {
    // These APIs create jobs by their deterministic resource name. A replay can see AlreadyExists.
    if (e instanceof HttpError && e.status === 409 &&
        ((pool.provider === 'gcp' && e.code === 'ALREADY_EXISTS') ||
         (pool.provider === 'azure' && e.code === 'TaskExists') ||
         (pool.provider === 'coreweave' && e.code === 'AlreadyExists')))
      return resourceName(s);
    throw e;
  }
}

export async function observe(pool: RemotePool, s: RunSpec, remoteId?: string | null, desktop = false): Promise<Observation> {
  try {
    return await executor(pool).observe(s, remoteId, desktop);
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return { state: 'missing' };
    throw e;
  }
}

export async function release(pool: RemotePool, s: RunSpec, remoteId?: string | null) {
  try {
    await executor(pool).release(s, remoteId);
  } catch (e) {
    if (!(e instanceof HttpError && e.status === 404)) throw e;
  }
}
