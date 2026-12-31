import { readFile, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { parseDocument, stringify } from 'yaml';
import { z } from 'zod';

export const gpu = z.enum(['auto', 't4', 'l4', 'a10', 'a10g', 'a100', 'a100-40gb', 'a100-80gb', 'h100', 'h200', 'p4', 'v100-16gb', 'v100-32gb', 'l40', 'l40s', 'b200', 'b300', 'gb200', 'gb300', 'rtx-pro-4500', 'rtx-pro-6000', 'gh200', 'h100-nvl', 'a6000', 'quadro-rtx-6000']);
export const gpuCount = z.number().int().min(1).max(256);
const scaling = z
  .object({ min: z.number().int().min(0).max(10000), max: z.number().int().min(0).max(10000) })
  .strict()
  .refine((s) => s.min <= s.max, 'min must be at most max');
export const projectSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .regex(/[a-zA-Z0-9]/),
    gpu: gpu.default('auto'),
    connection: z.string().trim().min(1).optional(),
    gpuCount: gpuCount.optional(),
    container: z.object({ dockerfile: z.string().min(1) }).strict(),
    timeout: z.number().int().min(1).max(86400).default(300),
    scaling: scaling.default({ min: 0, max: 10 }),
  })
  .strict();
export async function initProject() {
  const name =
    basename(process.cwd())
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'my-model';
  const template = projectSchema.parse({ name, container: { dockerfile: './Dockerfile' } });
  try {
    await writeFile('scope.yaml', stringify(template), { flag: 'wx' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST')
      throw new Error('scope.yaml already exists. Run scope validate.');
    throw e;
  }
}
export async function project() {
  let raw;
  try {
    raw = await readFile(resolve('scope.yaml'), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error('No scope.yaml here. Run scope init in your project folder.');
    throw e;
  }
  const doc = parseDocument(raw);
  if (doc.errors.length) throw new Error('scope.yaml: ' + doc.errors[0]!.message);
  const result = projectSchema.safeParse(doc.toJS({ maxAliasCount: 50 }));
  if (!result.success)
    throw new Error(
      'Invalid scope.yaml\n' +
        result.error.issues.map((i) => '  ' + i.path.join('.') + ' ' + i.message).join('\n'),
    );
  return result.data;
}
