import { mkdir, open, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { PipelineError } from './errors.ts';
import type { Paths } from './paths.ts';

/**
 * One ingest at a time on this machine. `pnpm ingest` (and so `pnpm sync`
 * and `pnpm deploy`) and the Film Lab's roll import (import-roll.ts) all
 * rewrite generated/source-hashes.json, generated/index.json and albums/;
 * two at once would lose one's writes. The lock is a file holding the
 * owner's pid, created exclusively; one left by a process that has since
 * died is taken over. A second ingest waits for the first rather than
 * failing, so a deploy started during an upload simply runs after it.
 */

const POLL_MS = 1000;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function lockPath(paths: Paths): string {
  return join(paths.generated, 'ingest.lock');
}

export async function acquireIngestLock(
  paths: Paths,
  options: { timeoutMs?: number; onWait?: (pid: number) => void } = {},
): Promise<() => Promise<void>> {
  const path = lockPath(paths);
  await mkdir(paths.generated, { recursive: true });
  const deadline = Date.now() + (options.timeoutMs ?? 60 * 60 * 1000);
  let told = false;
  for (;;) {
    try {
      const handle = await open(path, 'wx');
      await handle.writeFile(String(process.pid));
      await handle.close();
      return async () => {
        // Only ever remove our own lock.
        const owner = await readFile(path, 'utf8').catch(() => '');
        if (owner.trim() === String(process.pid)) await rm(path, { force: true });
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const pid = Number.parseInt(await readFile(path, 'utf8').catch(() => ''), 10);
    if (!Number.isInteger(pid) || pid <= 0 || (pid !== process.pid && !alive(pid))) {
      await rm(path, { force: true });
      continue;
    }
    if (pid === process.pid) {
      throw new PipelineError('This process already holds the ingest lock.');
    }
    if (Date.now() > deadline) {
      throw new PipelineError(
        `Another ingest (pid ${String(pid)}) is still running; try again later.`,
      );
    }
    if (!told) {
      options.onWait?.(pid);
      told = true;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}
