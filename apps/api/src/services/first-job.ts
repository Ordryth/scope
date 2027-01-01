import type { Database } from '@scope/db';
import { ApiError } from '@scope/shared';
import { awsInstance } from '../market/config.js';
import { approvedImage, executorConfig, type Connection } from './connections.js';
import { prepareFirstDeployment } from './deployment.service.js';
import { verifiedProfile } from './runner-profile.js';

async function exampleConfig(connection: Connection) {
  if (connection.provider !== 'aws') {
    const profile = verifiedProfile(connection);
    return { firstJobImage: profile.firstJobImage, trustedImages: profile.trustedImages, pools: [profile] };
  }
  if (connection.status !== 'verified')
    throw new ApiError('CONFLICT', 'Verify the AWS connection before preparing the CUDA example.');
  const config = await executorConfig(connection);
  const pools = config.pools.filter(pool => !pool.spot && awsInstance(pool));
  // Prefer the existing single-A10G example, then the lowest whole-node hourly rate.
  pools.sort((a, b) =>
    Number(b.gpu === 'a10g' && b.cards === 1) - Number(a.gpu === 'a10g' && a.cards === 1) ||
    a.hourlyMicros * a.cards - b.hourlyMicros * b.cards);
  return {
    firstJobImage: config.firstJobImage, trustedImages: config.trustedImages,
    pools: pools.map(pool => ({ ...pool, instanceType: awsInstance(pool) })),
  };
}

export async function prepareFirstJob(db: Database, connection: Connection) {
  const config = await exampleConfig(connection);
  const image = config.firstJobImage;
  if (!image || !approvedImage(config.trustedImages, image)) {
    const setting = connection.provider === 'aws' ? 'first_job_image in the AWS runner stack' : 'firstJobImage in runner.json';
    throw new ApiError('CONFLICT', 'Publish the CUDA example, approve its exact digest, and set ' + setting + '.');
  }
  const shape = config.pools[0];
  if (!shape) throw new ApiError('CONFLICT', 'Configure an on-demand GPU pool in the selected region.');
  const deploymentId = await prepareFirstDeployment(db, connection.orgId, image, shape.gpu, shape.cards);
  const pools = config.pools.filter(p => p.gpu === shape.gpu && p.cards >= shape.cards)
    .map(p => ({ gpu: p.gpu, cards: shape.cards, vram: p.vram, instance: p.instanceType }));
  return { deploymentId, image, pools };
}
