import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { SandboxClient } from './client.ts';
import { syncOnce, type Report } from './sync.ts';

const exec = promisify(execFile);

/**
 * Git mode: the synced folder is (in) a git repository, like Mimir's Well. Each run pulls the
 * repo, syncs, commits whatever changed in the folder and pushes, so the repo's history records
 * every change from Sandbox and the sync state travels with it to the next machine or CI run.
 *
 * Conflicts are committed with their markers: the state file has already moved on to Sandbox's
 * side, so the file as merged is what the repo must hold. The run then exits with 2 so a person
 * (or a red CI run) notices.
 */
export async function gitSync(
  root: string,
  token: string,
  options: { client?: SandboxClient; message?: string } = {},
): Promise<Report & { git: { committed: boolean; pushed: boolean } }> {
  const git = async (...args: string[]) =>
    (await exec('git', ['-C', root, ...args], { maxBuffer: 20 * 1024 * 1024 })).stdout.trim();
  try {
    await git('rev-parse', '--show-toplevel');
  } catch {
    throw new Error(`${root} isn't in a git repository. Run without --git, or git init it first.`);
  }
  const upstream = await git('rev-parse', '--abbrev-ref', '@{u}').then(
    () => true,
    () => false,
  );
  if (upstream) await git('pull', '--rebase', '--autostash');

  const report = await syncOnce(root, token, { client: options.client });

  await git('add', '-A', '--', '.');
  const staged = await git('diff', '--cached', '--name-only', '--', '.');
  if (!staged) return { ...report, git: { committed: false, pushed: false } };
  const counts = [
    report.pulled.length && `${report.pulled.length} from Sandbox`,
    report.pushed.length + report.created.length &&
      `${report.pushed.length + report.created.length} to Sandbox`,
    report.conflicts.length && `${report.conflicts.length} to settle`,
  ].filter(Boolean);
  const subject =
    options.message ?? `Sync with Sandbox${counts.length ? `: ${counts.join(', ')}` : ''}`;
  await git('commit', '-q', '-m', subject, '--', '.');
  if (!upstream) return { ...report, git: { committed: true, pushed: false } };
  // Someone pushed meanwhile: take their commits and try again.
  for (let attempt = 0; ; attempt++) {
    try {
      await git('push', '-q');
      return { ...report, git: { committed: true, pushed: true } };
    } catch (error) {
      if (attempt >= 2) throw error;
      await git('pull', '--rebase');
    }
  }
}
