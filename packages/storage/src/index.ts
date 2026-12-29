/** Binary object operations shared by storage backends. */
export interface ObjectStorage {
  /** Create or replace an object. */
  put(key: string, data: Uint8Array): Promise<void>;
  /** Read the complete object. */
  get(key: string): Promise<Uint8Array>;
  /** Remove the object if present. */
  delete(key: string): Promise<void>;
}

export { LocalStorage, localJobStorage } from './local.js';
export { S3Storage } from './s3.js';
