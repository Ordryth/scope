import { createHash } from 'node:crypto';
import { and, asc, desc, eq, gt, lt, ne, or } from 'drizzle-orm';
import type { z } from 'zod';
import { deployments, type Database } from '@scope/db';
import { ApiError, slugify, uuidPart, type createDeployment, type patchDeployment } from '@scope/shared';

export interface Page { after?: string; before?: string; limit: number }

export function pageResult<T extends { id: string }>(rows: T[], page: Page) {
  const data = rows.slice(0, page.limit);
  if (page.before) data.reverse();
  return { data, pageInfo: { startCursor: data[0]?.id ?? null, endCursor: data.at(-1)?.id ?? null, hasMore: rows.length > page.limit } };
}

function present(d: typeof deployments.$inferSelect) {
  return { ...d, id: 'dep_' + d.id, orgId: 'org_' + d.orgId, gpuType: d.gpuType ?? 'auto',
    createdAt: d.createdAt.toISOString(), updatedAt: (d.updatedAt ?? d.createdAt).toISOString() };
}

export async function findDeployment(db: Database, orgId: string, id: string) {
  const [row] = await db.select().from(deployments).where(and(eq(deployments.orgId, orgId),
    eq(deployments.id, uuidPart(id)), ne(deployments.status, 'deleted')));
  if (!row) throw new ApiError('NOT_FOUND', 'Deployment not found');
  return row;
}

// User-created slugs contain only letters, digits and hyphens.
const examplePrefix = 'scope:first-job:';
export function isFirstDeployment(deployment: Pick<typeof deployments.$inferSelect, 'slug'>) {
  return deployment.slug.startsWith(examplePrefix);
}

type Gpu = Exclude<typeof deployments.$inferSelect.gpuType, 'auto' | null>;
export async function prepareFirstDeployment(db: Database, orgId: string, image: string, gpu: Gpu = 'a10g', cards = 1) {
  // Preserve the original single-A10G example in existing workspaces.
  const identity = gpu === 'a10g' && cards === 1 ? image : JSON.stringify([image, gpu, cards]);
  const slug = examplePrefix + createHash('sha256').update(identity).digest('hex');
  return db.transaction(async tx => {
    const [created] = await tx.insert(deployments).values({
      orgId, slug, name: `CUDA memory check (${cards > 1 ? cards + ' x ' : ''}${gpu.toUpperCase()})`, containerImage: image, gpuType: gpu, gpuCount: cards,
      timeoutSeconds: 120, minWorkers: 0, maxWorkers: 1,
    }).onConflictDoNothing().returning({ id: deployments.id });
    if (created) return 'dep_' + created.id;
    const [existing] = await tx.select({ id: deployments.id }).from(deployments).where(and(
      eq(deployments.orgId, orgId), eq(deployments.slug, slug), eq(deployments.status, 'active'),
    ));
    if (!existing) throw new ApiError('CONFLICT', 'The example deployment changed. Prepare it again.');
    return 'dep_' + existing.id;
  });
}

/** Manage deployments visible to the authenticated organization. */
export function deploymentService(db: Database) {
  return {
    async create(orgId: string, body: z.output<typeof createDeployment>) {
      const [d] = await db.insert(deployments).values({ ...body, orgId, slug: slugify(body.name), updatedAt: new Date() }).returning();
      return present(d!);
    },
    async get(orgId: string, id: string) { return present(await findDeployment(db, orgId, id)); },
    async list(orgId: string, page: Page & { match?: string }) {
      const rows = await db.select().from(deployments).where(and(eq(deployments.orgId, orgId), ne(deployments.status, 'deleted'),
        page.match ? or(eq(deployments.name, page.match), eq(deployments.slug, page.match)) : undefined,
        page.after ? gt(deployments.id, uuidPart(page.after)) : undefined,
        page.before ? lt(deployments.id, uuidPart(page.before)) : undefined))
        .orderBy((page.before ? desc : asc)(deployments.id)).limit(page.limit + 1);
      return pageResult(rows.map(present), page);
    },
    async update(orgId: string, id: string, body: z.output<typeof patchDeployment> | {status: 'deleted'}) {
      return db.transaction(async tx => {
        const where = and(eq(deployments.orgId, orgId), eq(deployments.id, uuidPart(id)), ne(deployments.status, 'deleted'));
        const [current] = await tx.select().from(deployments).where(where).for('update');
        if (!current) throw new ApiError('NOT_FOUND', 'Deployment not found');
        if (current.slug.startsWith('gpu-job:') && body.status !== 'deleted')
          throw new ApiError('CONFLICT','This image run has a fixed specification. Prepare a new image run to change it.');
        if (isFirstDeployment(current) && body.status !== 'deleted')
          throw new ApiError('CONFLICT', 'The CUDA example is read-only. Create a deployment to use your own image.');
        const merged = { ...current, ...body };
        if (merged.minWorkers > merged.maxWorkers) throw new ApiError('BAD_REQUEST', 'minWorkers exceeds maxWorkers');
        const [d] = await tx.update(deployments).set({ ...body, slug: merged.name === current.name ? current.slug : slugify(merged.name), updatedAt: new Date() }).where(where).returning();
        return present(d!);
      });
    },
  };
}
