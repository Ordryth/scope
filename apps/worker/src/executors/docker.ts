import Docker from 'dockerode';
import { Readable, addAbortSignal } from 'node:stream';
import { createInterface } from 'node:readline';

interface Workload {
  image: string;
  input: unknown;
  env: Record<string, string>;
  jobId: string;
  token: string;
  attempt: number;
  timeoutSeconds: number;
}

const name = (token: string) => 'scope-local-' + token;
function missing(error: unknown) { return (error as { statusCode?: number })?.statusCode === 404; }

/** Remove only a container bearing the execution token assigned by the worker. */
export async function removeExecution(docker: Docker, token: string) {
  const container = docker.getContainer(name(token));
  try {
    const info = await container.inspect();
    if (info.Config.Labels?.['scope.execution'] !== token) throw new Error('Container ownership mismatch');
    await container.remove({ force: true, v: true });
  } catch (error) { if (!missing(error)) throw error; }
}

function environment(job: Workload) {
  const env: Record<string, string> = { ...job.env };
  for (const [key, value] of Object.entries(job.input ?? {})) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) env['SCOPE_INPUT_' + key] = typeof value === 'string' ? value : JSON.stringify(value);
  }
  env.SCOPE_JOB_INPUT = JSON.stringify(job.input ?? null);
  env.SCOPE_JOB_ID = 'job_' + job.jobId;
  env.SCOPE_JOB_ATTEMPT = String(job.attempt);
  return Object.entries(env).map(([k, v]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || v.includes('\0')) throw new Error('Invalid container environment');
    return k + '=' + v;
  });
}

async function ensureImage(docker: Docker, image: string, signal: AbortSignal) {
  try { await docker.getImage(image).inspect(); signal.throwIfAborted(); return; }
  catch (error) { if (!missing(error)) throw error; }
  const stream = await docker.pull(image, { abortSignal: signal }) as Readable;
  const progress = createInterface({ input: addAbortSignal(signal, stream) });
  try {
    for await (const line of progress) {
      const event = JSON.parse(line);
      if (event.error) throw new Error('Image pull failed: ' + String(event.error).slice(-1000));
    }
    signal.throwIfAborted();
  } finally { progress.close(); stream.destroy(); }
}

// Docker multiplexes stdout and stderr with an eight-byte header per frame.
function diagnostic(logs: Buffer) {
  let text = '';
  for (let offset = 0; offset + 8 <= logs.length;) {
    const size = logs.readUInt32BE(offset + 4);
    text = (text + logs.toString('utf8', offset + 8, offset + 8 + size)).slice(-2000);
    offset += 8 + size;
  }
  return text.trim().replaceAll('\0', '');
}

/** Run the image's own entrypoint and collect its output volume as an opaque tar archive. */
export async function executeDocker(docker: Docker, job: Workload,
  storeArchive: (archive: Readable) => Promise<{ size: number; checksum: string }>) {
  const signal = AbortSignal.timeout(job.timeoutSeconds * 1000);
  console.info('Preparing image', job.jobId, job.attempt, JSON.stringify(job.image));
  await ensureImage(docker, job.image, signal);
  try {
    const container = await docker.createContainer({
      name: name(job.token), Image: job.image, Env: environment(job), abortSignal: signal,
      Labels: { 'scope.execution': job.token, 'scope.job': job.jobId },
      Volumes: { '/output': {} },
      HostConfig: {
        NetworkMode: 'none', CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges'],
        Memory: 1024 * 1024 * 1024, NanoCpus: 2000000000, PidsLimit: 256,
        LogConfig: { Type: 'json-file', Config: { 'max-size': '1m', 'max-file': '1' } },
      },
    });
    await container.start({ abortSignal: signal });
    console.info('Container started', job.jobId, job.attempt, container.id);
    const result = await container.wait({ abortSignal: signal });
    if (result.StatusCode !== 0) {
      const logs = await container.logs({ stdout: true, stderr: true, tail: 16 });
      throw new Error(`Container exited with code ${result.StatusCode}: ${diagnostic(logs)}`);
    }
    const archive = await container.getArchive({ path: '/output/.', abortSignal: signal }) as Readable;
    return await storeArchive(addAbortSignal(signal, archive));
  } catch (error) {
    if (signal.aborted) throw new Error(`Deployment timeout after ${job.timeoutSeconds} seconds`);
    throw error;
  } finally {
    await removeExecution(docker, job.token);
  }
}
