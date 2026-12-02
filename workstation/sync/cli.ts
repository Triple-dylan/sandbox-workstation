#!/usr/bin/env node
import { resolve } from 'node:path';
import { SandboxClient } from './client.ts';
import { describe, readConfig, syncOnce, writeConfig } from './sync.ts';
import { gitSync } from './git.ts';

/**
 * sandbox-sync: keeps a folder of Markdown files and a Sandbox workspace (or one folder in it) in
 * step, both ways. The token is an agent seat's (`sbx_…`), read from SANDBOX_TOKEN and never saved.
 *
 *   sandbox-sync init <dir> --url https://sandbox.example --space <id or name> [--folder <id or name>] [--private]
 *   sandbox-sync run [dir] [--watch <seconds>] [--git]
 *
 * docs/SYNC.md explains setting it up.
 */

const USAGE = `Usage:
  sandbox-sync init <dir> --url <sandbox address> --space <workspace id or name> [--folder <folder id or name>] [--private]
  sandbox-sync run [dir] [--watch <seconds>] [--git]

--git: the folder is in a git repo; each run pulls, syncs, commits and pushes.

The agent seat's token comes from SANDBOX_TOKEN.`;

function parse(argv: string[]) {
  const flags: Record<string, string | true> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) rest.push(arg);
    else if (['private', 'git'].includes(arg.slice(2))) flags[arg.slice(2)] = true;
    else flags[arg.slice(2)] = argv[++i] ?? '';
  }
  return { flags, rest };
}

const token = () => {
  const value = process.env.SANDBOX_TOKEN ?? '';
  if (!value.startsWith('sbx_'))
    throw new Error('Set SANDBOX_TOKEN to the agent seat token (it starts with sbx_).');
  return value;
};

async function init(dir: string, flags: Record<string, string | true>) {
  const url = typeof flags.url === 'string' ? flags.url : '';
  if (!/^https?:\/\//.test(url)) throw new Error('Give --url, the Sandbox address.');
  const client = new SandboxClient(url, token());
  const spaces = await client.spaces();
  const wanted = String(flags.space ?? '');
  const space =
    spaces.find((s) => s.id === wanted) ??
    spaces.find((s) => s.name.toLowerCase() === wanted.toLowerCase());
  if (!space)
    throw new Error(
      `Give --space, one of this agent's workspaces: ${spaces.map((s) => `"${s.name}" (${s.id})`).join(', ') || 'none yet'}.`,
    );
  let folderId: string | null = null;
  if (typeof flags.folder === 'string' && flags.folder) {
    const folders = await client.folders(space.id);
    const folder =
      folders.find((f) => f.id === flags.folder) ??
      folders.find((f) => f.title.toLowerCase() === String(flags.folder).toLowerCase());
    if (!folder)
      throw new Error(`No folder "${flags.folder}" in ${space.name} that this agent can see.`);
    folderId = folder.id;
  }
  await writeConfig(dir, {
    url,
    spaceId: space.id,
    folderId,
    visibility: flags.private ? 'private' : 'space',
    ignore: [],
  });
  console.log(
    `Set up: ${dir} ↔ ${space.name}${folderId ? ' (one folder)' : ''}. Run "sandbox-sync run" to sync.`,
  );
}

async function run(dir: string, flags: Record<string, string | true>) {
  await readConfig(dir);
  const secret = token();
  const every = Number(flags.watch);
  for (;;) {
    const done = flags.git ? await gitSync(dir, secret) : null;
    const report = done ?? (await syncOnce(dir, secret));
    let text = describe(report);
    if (done?.git.committed)
      text += done.git.pushed ? '\nCommitted and pushed.' : '\nCommitted (no upstream to push to).';
    if (!(every > 0) || text !== 'Already in step.')
      console.log(`[${new Date().toISOString()}] ${text}`);
    if (!(every > 0)) {
      if (report.conflicts.length) process.exitCode = 2;
      return;
    }
    await new Promise((r) => setTimeout(r, Math.max(5, every) * 1000));
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const { flags, rest } = parse(args);
  const dir = resolve(rest[0] ?? '.');
  if (command === 'init') return init(dir, flags);
  if (command === 'run') return run(dir, flags);
  console.log(USAGE);
  if (command && command !== 'help') process.exitCode = 1;
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
