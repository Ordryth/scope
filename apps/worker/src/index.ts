import { requiredEnv } from '@scope/shared';
import { createWorker } from './worker.js';

const worker = createWorker(requiredEnv('REDIS_URL'));
worker.on('error', error => console.error('Worker error', error));
worker.on('failed', (job, error) => console.error('Job failed', job?.id, error.message));
worker.on('ready', () => console.info('Worker ready'));

async function stop() {
  try { await worker.close(); }
  catch (error) { console.error('Worker shutdown failed', error); process.exitCode = 1; }
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
