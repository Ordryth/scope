import { Storage } from '@google-cloud/storage';
import { DefaultAzureCredential } from '@azure/identity';
import {
  BlobServiceClient,
  BlobSASPermissions,
  generateBlobSASQueryParameters,
  SASProtocol,
} from '@azure/storage-blob';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  paginateListObjectsV2,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { CheckpointStore } from '@scope/db';
type Location =
  | { provider: 'gcp'; bucket: string }
  | { provider: 'azure'; bucket: string; storageAccount: string }
  | { provider: 'coreweave' | 'lambda' | 'runpod' | 'aws'; bucket: string; s3Region: string };

export const azureIdentity = new DefaultAzureCredential();
const gcs = new Storage();
const clients = new Map<string, S3Client>();
export async function artifactUrl(p: Location, key: string, write = false) {
  const expiresOn = new Date(Date.now() + (write ? 48 : 24) * 3600000);
  if (p.provider === 'gcp') {
    const [url] = await gcs
      .bucket(p.bucket)
      .file(key)
      .getSignedUrl({ version: 'v4', action: write ? 'write' : 'read', expires: expiresOn });
    return url;
  }
  if (p.provider === 'azure') {
    const service = new BlobServiceClient(
      'https://' + p.storageAccount + '.blob.core.windows.net',
      azureIdentity,
    );
    const startsOn = new Date(Date.now() - 300000);
    const delegation = await service.getUserDelegationKey(startsOn, expiresOn);
    const sas = generateBlobSASQueryParameters(
      {
        containerName: p.bucket,
        blobName: key,
        startsOn,
        expiresOn,
        protocol: SASProtocol.Https,
        permissions: BlobSASPermissions.parse(write ? 'cw' : 'r'),
      },
      delegation,
      p.storageAccount,
    );
    return service.getContainerClient(p.bucket).getBlockBlobClient(key).url + '?' + sas;
  }
  const s3 =
    clients.get(p.s3Region) ??
    new S3Client({ region: p.s3Region, requestChecksumCalculation: 'WHEN_REQUIRED' });
  clients.set(p.s3Region, s3);
  const opts = { Bucket: p.bucket, Key: key };
  return getSignedUrl(s3, write ? new PutObjectCommand(opts) : new GetObjectCommand(opts), {
    expiresIn: write ? 172800 : 86400,
  });
}
export async function artifactSize(p: Location, key: string) {
  if (p.provider === 'gcp') return Number((await gcs.bucket(p.bucket).file(key).getMetadata())[0].size);
  if (p.provider === 'azure') {
    const service = new BlobServiceClient(
      'https://' + p.storageAccount + '.blob.core.windows.net',
      azureIdentity,
    );
    return (await service.getContainerClient(p.bucket).getBlobClient(key).getProperties()).contentLength;
  }
  const s3 = clients.get(p.s3Region) ?? new S3Client({ region: p.s3Region });
  clients.set(p.s3Region, s3);
  return (await s3.send(new HeadObjectCommand({ Bucket: p.bucket, Key: key }))).ContentLength;
}

function location(s: CheckpointStore): Location {
  if (s.provider === 'gcs') return { provider: 'gcp', bucket: s.bucket };
  if (s.provider === 'blob') return { provider: 'azure', bucket: s.bucket, storageAccount: s.account! };
  return { provider: 'aws', bucket: s.bucket, s3Region: s.region! };
}
export function checkpointReadUrl(s: CheckpointStore, key: string, client?: S3Client) {
  if (client) return getSignedUrl(client, new GetObjectCommand({ Bucket: s.bucket, Key: key }), { expiresIn: 86400 });
  return artifactUrl(location(s), key);
}
function checkpointS3(s: CheckpointStore) {
  const client = clients.get(s.region!) ?? new S3Client({ region: s.region });
  clients.set(s.region!, client);
  return client;
}
function blobContainer(s: CheckpointStore) {
  return new BlobServiceClient(
    'https://' + s.account + '.blob.core.windows.net',
    azureIdentity,
  ).getContainerClient(s.bucket);
}
export async function checkpointObjects(s: CheckpointStore, prefix: string, client?: S3Client) {
  const keys: string[] = [];
  if (s.provider === 's3') {
    for await (const page of paginateListObjectsV2(
      { client: client ?? checkpointS3(s) },
      { Bucket: s.bucket, Prefix: prefix },
    ))
      for (const o of page.Contents ?? []) if (o.Key) keys.push(o.Key);
  } else if (s.provider === 'gcs') {
    const [files] = await gcs.bucket(s.bucket).getFiles({ prefix });
    keys.push(...files.map((f) => f.name));
  } else {
    for await (const o of blobContainer(s).listBlobsFlat({ prefix })) keys.push(o.name);
  }
  return keys;
}
export async function removeCheckpoint(s: CheckpointStore, key: string, client?: S3Client) {
  if (s.provider === 's3')
    await (client ?? checkpointS3(s)).send(new DeleteObjectCommand({ Bucket: s.bucket, Key: key }));
  else if (s.provider === 'gcs') await gcs.bucket(s.bucket).file(key).delete({ ignoreNotFound: true });
  else
    await blobContainer(s)
      .deleteBlob(key)
      .catch((e) => {
        if (e.statusCode !== 404) throw e;
      });
}
