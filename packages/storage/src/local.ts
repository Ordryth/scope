import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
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

  /** {@inheritDoc ObjectStorage.get} */
  get(key: string): Promise<Uint8Array> {
    return readFile(this.path(key));
  }

  /** {@inheritDoc ObjectStorage.delete} */
  delete(key: string): Promise<void> {
    return rm(this.path(key), { force: true });
  }
}
