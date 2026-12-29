import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import type { ObjectStorage } from './index.js';

/** Store objects as files under a caller-supplied directory. */
export class LocalStorage implements ObjectStorage {
  private readonly root: string;

  constructor(directory: string) {
    this.root = resolve(directory);
  }

  private path(key: string): string {
    // Opaque object keys can contain separators or OS-reserved characters.
    return join(this.root, createHash('sha256').update(key).digest('hex'));
  }

  /** {@inheritDoc ObjectStorage.put} */
  async put(key: string, data: Uint8Array): Promise<void> {
    await mkdir(this.root, { recursive: true });
    const temp = join(this.root, randomUUID());
    try {
      await writeFile(temp, data, { flag: 'wx' });
      await rename(temp, this.path(key));
    } finally {
      await rm(temp, { force: true });
    }
  }

  /** Atomically store a streamed result while computing its size and digest. */
  async putStream(key: string, source: Readable) {
    await mkdir(this.root, { recursive: true });
    const temp = join(this.root, randomUUID());
    const hash = createHash('sha256');
    let size = 0;
    const meter = new Transform({ transform(chunk: Buffer, _encoding, next) {
      size += chunk.length;
      hash.update(chunk);
      next(null, chunk);
    } });
    try {
      await pipeline(source, meter, createWriteStream(temp, { flags: 'wx' }));
      await rename(temp, this.path(key));
      return { size, checksum: hash.digest('hex') };
    } finally { await rm(temp, { force: true }); }
  }

  /** Open a stored object for a streaming download. */
  async openStream(key: string) {
    return (await open(this.path(key), 'r')).createReadStream();
  }

  /** {@inheritDoc ObjectStorage.get} */
  get(key: string): Promise<Uint8Array> {
    return readFile(this.path(key));
  }

  /** {@inheritDoc ObjectStorage.delete} */
  delete(key: string): Promise<void> {
    return rm(this.path(key), { force: true });
  }
}

/** Resolve the shared local object root consistently from either workspace process. */
export function localJobStorage() {
  return new LocalStorage(resolve(fileURLToPath(new URL('../../../', import.meta.url)), process.env.STORAGE_LOCAL_PATH || 'outputs'));
}
