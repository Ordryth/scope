import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { ObjectStorage } from './index.js';

/** Store objects in one S3 bucket using a caller-owned client. */
export class S3Storage implements ObjectStorage {
  constructor(private readonly client: S3Client, private readonly bucket: string) {}

  /** {@inheritDoc ObjectStorage.put} */
  async put(key: string, data: Uint8Array): Promise<void> {
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: data }));
  }

  /** {@inheritDoc ObjectStorage.get} */
  async get(key: string): Promise<Uint8Array> {
    const { Body } = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!Body) throw new Error('S3 returned an empty response body');
    return Body.transformToByteArray();
  }

  /** {@inheritDoc ObjectStorage.delete} */
  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }
}
