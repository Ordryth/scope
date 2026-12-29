import assert from 'node:assert/strict';
import process from 'node:process';
import test from 'node:test';
import postgres from 'postgres';

test('job defaults, tenant boundaries and deployment slugs', { skip: !process.env.DATABASE_URL }, async t => {
  const db = postgres(process.env.DATABASE_URL, { max: 1 });
  t.after(() => db.end());
  const rollback = new Error('roll back fixtures');
  await assert.rejects(db.begin(async tx => {
    const [a, b] = await tx`insert into organizations (name) values ('Test A'), ('Test B') returning id`;
    const [first, second] = await tx`
      insert into deployments (org_id, name, slug, container_image) values
      (${a.id}, 'Example', 'example', 'example:1'), (${b.id}, 'Example', 'example', 'example:1')
      returning id`;
    const [job] = await tx`insert into jobs (org_id, deployment_id) values (${a.id}, ${first.id}) returning *`;
    assert.equal(job.status, 'pending');
    assert.equal(job.priority, 10);
    assert.equal(job.worker_id, null);

    await assert.rejects(tx.savepoint(s => s`
      insert into deployments (org_id, name, slug, container_image)
      values (${a.id}, 'Duplicate', 'example', 'example:1')`), { code: '23505' });
    await assert.rejects(tx.savepoint(s => s`
      insert into jobs (org_id, deployment_id) values (${a.id}, ${second.id})`), { code: '23503' });
    await assert.rejects(tx.savepoint(s => s`
      update jobs set priority = 0 where id = ${job.id}`), { code: '23514' });
    await assert.rejects(tx.savepoint(s => s`
      insert into usage_records (org_id, job_id) values (${b.id}, ${job.id})`), { code: '23503' });
    throw rollback;
  }), error => error === rollback);
});
