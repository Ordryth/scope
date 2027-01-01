import { z } from 'zod';
import type { RunSpec, Upload } from '../launcher.js';

type State = 'missing' | 'queued' | 'running' | 'completed' | 'failed';
export interface Observation {
  state: State;
  id?: string;
  start?: number;
  end?: number;
  error?: string;
  interrupted?: boolean;
  deleting?: boolean;
}

export interface DesktopOptions { diskGb: number }

export interface Executor {
  launch(spec: RunSpec, upload: Upload, desktop?: DesktopOptions): Promise<string>;
  observe(spec: RunSpec, remoteId?: string | null, desktop?: boolean): Promise<Observation>;
  release(spec: RunSpec, remoteId?: string | null): Promise<void>;
}

export const resourceName = (s: RunSpec) => 'scope-' + (s.executionId ?? s.id);

export class HttpError extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super('Provider returned HTTP ' + status);
  }
}
const conflictBody = z.object({
  code: z.string().optional(),
  error: z.object({ status: z.string().optional() }).optional(),
});

export async function request<T>(url: string, token: string, method = 'GET', body?: unknown, headers?: Record<string, string>): Promise<T> {
  const r = await fetch(url, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
    headers: {
      authorization: token,
      'content-type': 'application/json',
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!r.ok) {
    if (r.status !== 409) throw new HttpError(r.status);
    const conflict = conflictBody.safeParse(await r.json().catch(() => null));
    throw new HttpError(409, conflict.data?.code ?? conflict.data?.error?.status);
  }
  const text = await r.text();
  return text ? (JSON.parse(text) as T) : ({} as T);
}
