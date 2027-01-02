import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { VoiceTier } from '@reader/shared';
import { emptyQuotaData, MemoryQuotaStore, type QuotaData } from './quota-store.js';

export class FileQuotaStore extends MemoryQuotaStore {
  private loaded = false;
  private writeSeq = 0;

  constructor(
    private readonly filePath: string,
    limits?: Partial<Record<VoiceTier, number>>
  ) {
    super(limits);
  }

  protected override async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    try {
      const raw = await readFile(this.filePath, 'utf-8');
      const parsed = JSON.parse(raw) as QuotaData;
      this.data = {
        months: parsed.months ?? {},
        aiDaily: parsed.aiDaily ?? {},
        authFailures: parsed.authFailures ?? {},
        anomalies: parsed.anomalies ?? [],
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
      this.data = emptyQuotaData();
    }
    this.loaded = true;
  }

  protected override async persist(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${++this.writeSeq}.tmp`;
    try {
      await writeFile(tmpPath, JSON.stringify(this.data, null, 2), 'utf-8');
      await rename(tmpPath, this.filePath);
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }
}
