import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A three-way merge of a doc changed on both sides since the last sync, line by line, with git's
 * own `git merge-file` (no repository needed). Clean when the two sides changed different lines;
 * otherwise the text holds git's conflict markers, "yours" for the file and "Sandbox" for the page.
 * Null when git isn't installed, so the caller keeps both versions instead.
 */
export function merge(
  yours: string,
  base: string,
  theirs: string,
): { text: string; clean: boolean } | null {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-sync-'));
  try {
    const files = ['yours', 'base', 'theirs'].map((name) => join(dir, name));
    [yours, base, theirs].forEach((text, i) =>
      writeFileSync(files[i], text.endsWith('\n') ? text : text + '\n'),
    );
    const run = spawnSync(
      'git',
      ['merge-file', '-p', '-L', 'yours', '-L', 'last sync', '-L', 'Sandbox', ...files],
      { encoding: 'utf8' },
    );
    if (run.error || run.status === null || run.status < 0) return null;
    return { text: run.stdout, clean: run.status === 0 };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Whether a file still holds unresolved conflict markers. */
export const hasConflict = (text: string) =>
  /^<<<<<<< /m.test(text) && /^=======$/m.test(text) && /^>>>>>>> /m.test(text);
