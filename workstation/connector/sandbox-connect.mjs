#!/usr/bin/env node
/**
 * sandbox-connect: wakes an agent on your own computer (Claude Code, Codex, or any command) when
 * someone @mentions its agent seat in a Sandbox chat or messages it directly, and posts its answer
 * back in the chat.
 *
 *   SANDBOX_TOKEN=sbx_… npx -y https://<your Sandbox>/connect/sandbox-connect.tgz claude --sandbox https://<your Sandbox>
 *
 * It keeps one request open to Sandbox's changes feed (`GET /api/v1/changes?wait=25`) with the
 * seat's token, so nothing on this computer has to be reachable from the internet. Each message
 * sent to the seat runs the agent once, in the folder you start it in, with the question and the
 * chat's latest messages on its standard input; whatever it prints is the answer.
 *
 * Safe by default: it answers only the seat's owner (`--anyone` opens it to everyone in the seat's
 * workspaces), and Claude Code and Codex may read files but not change them (`--edits` lets them
 * change files in the folder). One question runs at a time; each has 10 minutes (`--timeout`).
 *
 * No dependencies: Node 20 or later.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = '0.1.0';
/** Sandbox keeps messages to 8,000 characters. */
const MAX_ANSWER = 7900;
const CONTEXT_MESSAGES = 15;
const WAIT_SECONDS = 25;

const AGENTS = {
  claude: { label: 'Claude Code', command: 'claude' },
  codex: { label: 'Codex', command: 'codex' },
};

const HELP = `sandbox-connect ${VERSION}: answer @mentions in Sandbox with an agent on this computer.

  SANDBOX_TOKEN=sbx_… sandbox-connect <claude|codex> --sandbox https://<your Sandbox>
  SANDBOX_TOKEN=sbx_… sandbox-connect --command "<your agent>" --sandbox https://<your Sandbox>

  claude | codex      Run Claude Code (claude -p) or Codex (codex exec) for each question.
  --command "<cmd>"   Run any other command instead: the question goes to its standard input,
                      and what it prints is the answer.
  --sandbox <url>     Your Sandbox's address (or set SANDBOX_URL).
  --dir <folder>      Where the agent works (default: this folder).
  --anyone            Answer everyone in the agent's workspaces, not only its owner.
  --edits             Let Claude Code or Codex change files in that folder (default: read only).
  --timeout <min>     Minutes each answer may take (default 10).

The token comes from the agent's page in Sandbox (New agent, "Runs elsewhere"). Keep it out of
shared shells and files. Stop with Ctrl+C.`;

export function parseArgs(argv, env = {}) {
  const options = {
    agent: null,
    command: null,
    sandbox: env.SANDBOX_URL ?? null,
    token: env.SANDBOX_TOKEN ?? null,
    dir: process.cwd(),
    anyone: false,
    edits: false,
    timeoutMinutes: 10,
    help: false,
  };
  const rest = [...argv];
  const value = (flag) => {
    const v = rest.shift();
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} needs a value.`);
    return v;
  };
  while (rest.length) {
    const arg = rest.shift();
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--sandbox') options.sandbox = value(arg);
    else if (arg === '--dir') options.dir = resolve(value(arg));
    else if (arg === '--command') options.command = value(arg);
    else if (arg === '--anyone') options.anyone = true;
    else if (arg === '--edits') options.edits = true;
    else if (arg === '--timeout') {
      const minutes = Number(value(arg));
      if (!(minutes > 0)) throw new Error('--timeout takes a number of minutes.');
      options.timeoutMinutes = minutes;
    } else if (arg in AGENTS && !options.agent) options.agent = arg;
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (options.help) return options;
  if (!options.agent && !options.command)
    throw new Error('Say which agent: claude, codex, or --command "…".');
  if (options.agent && options.command) throw new Error('Give an agent or --command, not both.');
  if (!options.sandbox) throw new Error('Give your Sandbox address with --sandbox https://…');
  if (!/^https?:\/\//i.test(options.sandbox)) throw new Error('--sandbox must start with https://');
  options.sandbox = options.sandbox.replace(/\/+$/, '');
  if (!options.token)
    throw new Error("Set SANDBOX_TOKEN to the agent's token (it starts with sbx_).");
  return options;
}

const sleep = (ms, signal) =>
  new Promise((done) => {
    if (signal?.aborted) return done();
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', () => (clearTimeout(timer), done()), { once: true });
  });

class SandboxError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function client(options, signal) {
  return async (path, init = {}) => {
    const res = await fetch(options.sandbox + '/api/v1' + path, {
      ...init,
      headers: {
        authorization: `Bearer ${options.token}`,
        'content-type': 'application/json',
        'user-agent': `sandbox-connect/${VERSION}`,
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout((WAIT_SECONDS + 30) * 1000)]),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok)
      throw new SandboxError(res.status, data?.error ?? `Sandbox answered ${res.status}.`);
    return data;
  };
}

/** What the agent is told: who asked, what, and the chat's latest messages. */
export function promptFor({ me, label, dir, message, recent }) {
  const owner = me.owner?.name ?? 'its owner';
  const time = (at) => new Date(at).toISOString().slice(11, 16);
  const lines = recent
    .filter((m) => m.id !== message.id)
    .map(
      (m) =>
        `- ${m.author?.name ?? 'Someone'} (${time(m.createdAt)} UTC): ${m.text.replace(/\s+/g, ' ').slice(0, 600)}`,
    );
  return [
    `You are ${me.agent.name}, an agent in Sandbox, a shared workspace where people chat and write pages together.`,
    `You are running as ${label} on ${owner}'s computer, in the folder ${dir}.`,
    '',
    `${message.author?.name ?? 'Someone'} asked you this in a Sandbox chat:`,
    '',
    message.text,
    '',
    ...(lines.length
      ? ['The latest messages in that chat, oldest first, for context:', ...lines, '']
      : []),
    "If you have Sandbox's MCP tools, you can read its pages with them.",
    'Reply with your answer only. It is posted in the chat exactly as you write it, as Markdown, so keep it to what they need.',
  ].join('\n');
}

/** Runs the agent once with the prompt on standard input. Resolves with what it printed. */
export function runAgent(options, prompt, signal) {
  const windows = process.platform === 'win32';
  let command;
  let args = [];
  let outFile = null;
  let scratch = null;
  if (options.command) {
    command = options.command;
  } else if (options.agent === 'claude') {
    command = 'claude';
    args = [
      '-p',
      '--output-format',
      'text',
      ...(options.edits ? ['--permission-mode', 'acceptEdits'] : []),
    ];
  } else {
    scratch = mkdtempSync(join(tmpdir(), 'sandbox-connect-'));
    outFile = join(scratch, 'answer.txt');
    command = 'codex';
    args = [
      'exec',
      '--skip-git-repo-check',
      '--color',
      'never',
      '--sandbox',
      options.edits ? 'workspace-write' : 'read-only',
      '--output-last-message',
      windows ? `"${outFile}"` : outFile,
      '-',
    ];
  }
  return new Promise((done) => {
    const child = spawn(command, args, {
      cwd: options.dir,
      // A --command is a command line; claude and codex need the shell on Windows to find .cmd files.
      shell: !!options.command || windows,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Its own process group, so a timeout stops everything it started.
      detached: !windows,
      // The agent doesn't get the seat's token.
      env: { ...process.env, SANDBOX_TOKEN: undefined },
    });
    let out = '';
    let err = '';
    let reason = null;
    // The agent may start processes of its own (a shell, a test run): stop all of them.
    const kill = (sig) => {
      try {
        if (windows)
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
        else process.kill(-child.pid, sig);
      } catch {}
    };
    const stop = (why) => {
      reason ??= why;
      kill('SIGTERM');
      setTimeout(() => kill('SIGKILL'), 5000).unref();
    };
    const timer = setTimeout(() => stop('timeout'), options.timeoutMinutes * 60_000);
    const onAbort = () => stop('stopped');
    signal.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err = (err + d).slice(-4000)));
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
    let finished = false;
    const finish = (code, failure) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      let answer = out;
      if (outFile) {
        try {
          answer = readFileSync(outFile, 'utf8');
        } catch {}
      }
      if (scratch) rmSync(scratch, { recursive: true, force: true });
      done({
        code,
        answer: answer.trim(),
        stderr: err.trim(),
        reason: reason ?? failure ?? null,
      });
    };
    child.on('error', (e) => finish(null, e.code === 'ENOENT' ? 'missing' : 'failed'));
    child.on('close', (code) => finish(code));
  });
}

/** Whether `claude` or `codex` is installed here. */
function installed(options) {
  if (options.command) return Promise.resolve(true);
  return new Promise((done) => {
    const child = spawn(AGENTS[options.agent].command, ['--version'], {
      shell: process.platform === 'win32',
      stdio: 'ignore',
    });
    child.on('error', () => done(false));
    child.on('close', (code) => done(code === 0));
  });
}

/**
 * Connects and answers until `signal` aborts. `log` gets one line per event. Resolves with an
 * exit code: 0 when stopped, 1 when it can't go on (bad token, agent not installed).
 */
export async function connect(options, { signal: outer, log = console.log } = {}) {
  // Stopped from outside (Ctrl+C), or from inside when the token is turned away.
  const own = new AbortController();
  if (outer?.aborted) own.abort();
  outer?.addEventListener('abort', () => own.abort(), { once: true });
  const signal = own.signal;
  const label = options.command ? 'Your agent' : AGENTS[options.agent].label;
  if (!(await installed(options))) {
    log(`${label} isn't installed here: there is no \`${AGENTS[options.agent].command}\` command.`);
    return 1;
  }
  const api = client(options, signal);
  let me;
  try {
    me = await api('/me');
  } catch (error) {
    log(
      error.status === 401
        ? 'Sandbox turned that token away: it may be revoked, or the agent retired.'
        : `Can't reach Sandbox: ${error.message}`,
    );
    return 1;
  }
  const owner = me.owner?.name ?? 'its owner';
  const where = me.spaces.map((s) => s.name).join(', ');
  log(
    `Connected as ${me.agent.name}${where ? ` in ${where}` : ''}. ${label} answers here when someone @mentions it${options.anyone ? '' : ` (only ${owner})`}. Ctrl+C stops.`,
  );
  if (!me.spaces.length)
    log('It is in no workspaces yet: bring it into one from its page in Sandbox.');

  const queue = [];
  const turnedAway = new Map();
  let wake = null;
  const post = (chatId, text, replyTo) =>
    api(`/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text, replyTo }) });

  async function answer(message) {
    const asker = message.author?.name ?? 'Someone';
    const started = Date.now();
    log(`${asker} asked: ${message.text.replace(/\s+/g, ' ').slice(0, 80)}`);
    const dms = await api('/dms').catch(() => []);
    const inDm = dms.some((c) => c.id === message.chatId);
    // Answer in the question's thread; in a direct message, straight in the conversation.
    const replyTo = message.replyTo ?? (inDm ? null : message.id);
    const recent = await api(`/chats/${message.chatId}/messages?limit=${CONTEXT_MESSAGES}`).catch(
      () => [],
    );
    const prompt = promptFor({ me, label, dir: options.dir, message, recent });
    const result = await runAgent(options, prompt, signal);
    if (signal.aborted) return;
    const on = `${label} on ${owner}'s computer`;
    let text;
    if (result.reason === 'timeout')
      text = `${on} ran out of time (${options.timeoutMinutes} minutes) on this one.`;
    else if (result.reason === 'missing')
      text = `${on} isn't installed any more, so it couldn't answer.`;
    else if (result.code !== 0 || result.reason)
      text = `${on} stopped with an error and couldn't answer this one.`;
    else if (!result.answer) text = `${on} finished without an answer.`;
    else
      text =
        result.answer.length > MAX_ANSWER
          ? result.answer.slice(0, MAX_ANSWER) + '\n\n… (cut at Sandbox’s 8,000-character limit)'
          : result.answer;
    // Errors are shown here, on the computer, never in the chat.
    if (result.stderr && (result.code !== 0 || result.reason))
      log(result.stderr.split('\n').slice(-5).join('\n'));
    await post(message.chatId, text, replyTo);
    log(`Answered ${asker} in ${Math.round((Date.now() - started) / 1000)}s.`);
  }

  async function worker() {
    while (!signal.aborted) {
      const message = queue.shift();
      if (!message) {
        await new Promise((done) => {
          wake = done;
          signal.addEventListener('abort', done, { once: true });
        });
        wake = null;
        continue;
      }
      try {
        await answer(message);
      } catch (error) {
        if (!signal.aborted) log(`Couldn't answer: ${error.message}`);
      }
    }
  }

  async function heard(message) {
    if (!message.toMe || message.author?.kind !== 'human' || message.author.id === me.agent.id)
      return;
    const thread = message.replyTo ?? message.id;
    if (!options.anyone && message.author.id !== me.owner?.id) {
      // Say so once an hour per person, so they aren't left waiting.
      const last = turnedAway.get(message.author.id) ?? 0;
      if (Date.now() - last < 3_600_000) return;
      turnedAway.set(message.author.id, Date.now());
      log(`${message.author.name} asked, but only ${owner} may (--anyone changes that).`);
      await post(
        message.chatId,
        `I run on ${owner}'s computer and only take requests from ${owner}.`,
        thread,
      ).catch(() => {});
      return;
    }
    if (queue.length >= 20) {
      await post(
        message.chatId,
        `${label} on ${owner}'s computer has too many questions waiting. Ask again in a while.`,
        thread,
      ).catch(() => {});
      return;
    }
    queue.push(message);
    if (queue.length > 1) log(`${queue.length} questions waiting.`);
    wake?.();
  }

  const working = worker();
  let cursor = null;
  let backoff = 2;
  while (!signal.aborted) {
    const asked = Date.now();
    let page;
    try {
      page = await api(
        `/changes?wait=${WAIT_SECONDS}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      backoff = 2;
    } catch (error) {
      if (signal.aborted) break;
      if (error.status === 401) {
        log('Sandbox turned the token away: it was revoked, or the agent retired. Stopping.');
        own.abort();
        await working;
        return 1;
      }
      if (error.status === 400 && cursor) cursor = null;
      log(`Can't reach Sandbox (${error.message}). Trying again in ${backoff}s.`);
      await sleep(backoff * 1000, signal);
      backoff = Math.min(backoff * 2, 60);
      continue;
    }
    cursor = page.cursor;
    for (const change of page.changes)
      if (change.type === 'message.created') await heard(change.message).catch(() => {});
    // An older Sandbox answers at once instead of waiting: don't ask it in a tight loop.
    if (!page.more && !page.changes.length && Date.now() - asked < 1000) await sleep(3000, signal);
  }
  await working;
  return 0;
}

async function cli() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2), process.env);
  } catch (error) {
    console.error(`${error.message}\n\n${HELP}`);
    process.exit(2);
  }
  if (options.help) {
    console.log(HELP);
    return;
  }
  const stop = new AbortController();
  process.once('SIGINT', () => stop.abort());
  process.once('SIGTERM', () => stop.abort());
  process.exitCode = await connect(options, { signal: stop.signal });
}

// Run when started as a command (npx links the bin, so compare real paths).
let started = '';
try {
  started = realpathSync(process.argv[1] ?? '');
} catch {}
if (started === realpathSync(fileURLToPath(import.meta.url))) cli();
