import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import type { Message } from '../shared/types.ts';

/**
 * The local connector (`connector/sandbox-connect.mjs`), run as a real command against a real
 * Sandbox, with a stand-in for Claude Code: a small script that reads the question on its standard
 * input and prints an answer.
 */

const CONNECTOR = fileURLToPath(new URL('../connector/sandbox-connect.mjs', import.meta.url));
const opened: Awaited<ReturnType<typeof createApp>>[] = [];
const running: ChildProcess[] = [];
afterEach(async () => {
  for (const child of running.splice(0)) child.kill('SIGKILL');
  for (const app of opened.splice(0)) await app.close();
});

/** A stand-in agent: notes each run in `runs/`, then answers with the question it was given. */
function fakeAgent(behaviour: 'answer' | 'slow' | 'fail' = 'answer') {
  const dir = mkdtempSync(join(tmpdir(), 'fake-agent-'));
  const script = join(dir, 'agent.mjs');
  writeFileSync(
    script,
    `import { writeFileSync, mkdirSync } from 'node:fs';
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  mkdirSync(${JSON.stringify(join(dir, 'runs'))}, { recursive: true });
  writeFileSync(${JSON.stringify(join(dir, 'runs'))} + '/' + Date.now() + Math.random(), input);
  if (${JSON.stringify(behaviour)} === 'slow') return setTimeout(() => {}, 60000);
  if (${JSON.stringify(behaviour)} === 'fail') { console.error('boom'); process.exit(3); }
  const asked = input.split('\\n\\n')[2];
  console.log('Answer to: ' + asked + '\\nContext lines: ' + input.split('\\n').filter((l) => l.startsWith('- ')).length);
});
`,
  );
  const runs = () => {
    try {
      return readdirSync(join(dir, 'runs')).map((f) => readFileSync(join(dir, 'runs', f), 'utf8'));
    } catch {
      return [];
    }
  };
  return { command: `node "${script}"`, runs };
}

async function setup() {
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
  });
  opened.push(app);
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const { store, seats } = app;
  const dylan = await store.createHuman('Dylan');
  const maya = await store.createHuman('Maya');
  const launch = await store.createProject(dylan.id, 'Launch');
  await store.addMember(dylan.id, launch.id, maya.id);
  const { seat, token } = await seats.create(dylan.id, { name: 'Claude Code', spaceId: launch.id });
  const general = (
    await store.snapshot(dylan.id, [], { id: scriptedRuntime.id, label: scriptedRuntime.label })
  ).conversations.find((c) => c.kind === 'channel' && c.spaceId === launch.id)!;

  const start = (args: string[], tokenValue = token.token) => {
    const child = spawn(process.execPath, [CONNECTOR, ...args, '--sandbox', origin], {
      env: { ...process.env, SANDBOX_TOKEN: tokenValue },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    running.push(child);
    let log = '';
    child.stdout!.on('data', (d) => (log += d));
    child.stderr!.on('data', (d) => (log += d));
    const exited = new Promise<number | null>((r) => child.on('close', (code) => r(code)));
    const ready = async () => {
      for (let i = 0; i < 200 && !log.includes('Connected as'); i++) await pause(25);
      assert.match(log, /Connected as Claude Code in Launch/);
      // Its first request to the changes feed starts the feed at that moment.
      await pause(300);
    };
    return { child, ready, exited, log: () => log };
  };
  /** The seat's messages in a chat, once there are `n` of them. */
  const answers = async (chatId: string, n = 1) => {
    for (let i = 0; i < 400; i++) {
      const mine = (await store.messages(chatId)).filter(
        (m: Message) => m.authorId === seat.agent.id,
      );
      if (mine.length >= n) return mine;
      await pause(25);
    }
    assert.fail(`no answer from the connector in ${chatId}`);
  };
  return { app, store, seats, dylan, maya, launch, seat, token, general, start, answers };
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('connector: the owner @mentions it, the local agent answers in the thread', async () => {
  const { store, dylan, maya, seat, general, start, answers } = await setup();
  const agent = fakeAgent();
  await store.postMessage(maya.id, { conversationId: general.id, text: 'Before it started' });
  const connector = start(['--command', agent.command]);
  await connector.ready();

  await store.postMessage(maya.id, { conversationId: general.id, text: 'The build is red' });
  const ask = await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: '@Claude Code why is the build red?',
    addressedTo: seat.agent.id,
  });
  const [reply] = await answers(general.id);
  assert.equal(reply.replyTo, ask.id, 'in the thread of the question');
  assert.match(reply.text, /Answer to: @Claude Code why is the build red\?/);
  assert.match(reply.text, /Context lines: [23]/, "the chat's latest messages came along");
  const [prompt] = agent.runs();
  assert.match(prompt, /You are Claude Code, an agent in Sandbox/);
  assert.match(prompt, /on Dylan's computer/);
  assert.match(prompt, /Maya \(\d\d:\d\d UTC\): The build is red/);
  assert.equal(agent.runs().length, 1);
  assert.match(connector.log(), /Dylan asked: @Claude Code why is the build red\?/);
  // The log line follows the answer; give the pipe a moment.
  for (let i = 0; i < 100 && !/Answered Dylan/.test(connector.log()); i++) await pause(20);
  assert.match(connector.log(), /Answered Dylan/);

  // A direct message is answered in the conversation, not in a thread.
  const dm = await store.openDm(dylan.id, seat.agent.id);
  await store.postMessage(dylan.id, { conversationId: dm.id, text: 'And the deploy?' });
  const [direct] = await answers(dm.id);
  assert.equal(direct.replyTo, null);
  assert.match(direct.text, /Answer to: And the deploy\?/);

  // Messages that aren't to it, and its own answers, wake nothing. (Dylan's next word in the
  // channel would: Sandbox counts it as carrying on with the agent he just talked to.)
  await store.postMessage(maya.id, { conversationId: general.id, text: 'Thanks all' });
  await pause(500);
  assert.equal(agent.runs().length, 2);
});

test('connector: only its owner, unless started with --anyone', async () => {
  const { store, maya, seat, general, start, answers } = await setup();
  const agent = fakeAgent();
  const connector = start(['--command', agent.command]);
  await connector.ready();
  const ask = await store.postMessage(maya.id, {
    conversationId: general.id,
    text: '@Claude Code delete the repo',
    addressedTo: seat.agent.id,
  });
  const [reply] = await answers(general.id);
  assert.equal(reply.replyTo, ask.id);
  assert.equal(reply.text, "I run on Dylan's computer and only take requests from Dylan.");
  assert.equal(agent.runs().length, 0, 'the agent never ran');
  // Said once an hour per person, not to every message.
  await store.postMessage(maya.id, {
    conversationId: general.id,
    text: '@Claude Code please?',
    addressedTo: seat.agent.id,
  });
  await pause(600);
  assert.equal((await answers(general.id)).length, 1);
  connector.child.kill('SIGINT');
  assert.equal(await connector.exited, 0);

  const open = start(['--command', agent.command, '--anyone']);
  await open.ready();
  await store.postMessage(maya.id, {
    conversationId: general.id,
    text: '@Claude Code what time is it?',
    addressedTo: seat.agent.id,
  });
  const [, answer] = await answers(general.id, 2);
  assert.match(answer.text, /Answer to: @Claude Code what time is it\?/);
});

test('connector: an agent that fails or takes too long gets an honest reply', async () => {
  const { store, dylan, seat, general, start, answers } = await setup();
  const slow = start(['--command', fakeAgent('slow').command, '--timeout', '0.01']);
  await slow.ready();
  await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: '@Claude Code think hard',
    addressedTo: seat.agent.id,
  });
  const [late] = await answers(general.id);
  assert.equal(
    late.text,
    "Your agent on Dylan's computer ran out of time (0.01 minutes) on this one.",
  );
  slow.child.kill('SIGINT');
  await slow.exited;

  const failing = start(['--command', fakeAgent('fail').command]);
  await failing.ready();
  await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: '@Claude Code try again',
    addressedTo: seat.agent.id,
  });
  const [, broke] = await answers(general.id, 2);
  assert.equal(
    broke.text,
    "Your agent on Dylan's computer stopped with an error and couldn't answer this one.",
  );
  for (let i = 0; i < 100 && !/boom/.test(failing.log()); i++) await pause(20);
  assert.match(failing.log(), /boom/, 'the error is shown on the computer, not in the chat');
});

test('connector: stops when its token is turned away', async () => {
  const { seats, dylan, seat, token, start } = await setup();
  const bad = start(['--command', 'true'], 'sbx_not-a-real-token');
  assert.equal(await bad.exited, 1);
  assert.match(bad.log(), /turned that token away/);

  const connector = start(['--command', 'true']);
  await connector.ready();
  await seats.revokeToken(dylan.id, seat.agent.id, token.id);
  assert.equal(await connector.exited, 1);
  assert.match(connector.log(), /turned the token away/);
});

test('connector: missing setup is explained', async () => {
  const run = (args: string[], env: Record<string, string> = {}) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn(process.execPath, [CONNECTOR, ...args], {
        env: { PATH: process.env.PATH ?? '', ...env },
      });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('close', (code) => resolve({ code, out }));
    });
  assert.match((await run(['--help'])).out, /sandbox-connect .*answer @mentions/);
  const none = await run(['--sandbox', 'https://x.example'], { SANDBOX_TOKEN: 'sbx_x' });
  assert.equal(none.code, 2);
  assert.match(none.out, /Say which agent/);
  assert.match((await run(['claude', '--sandbox', 'https://x.example'])).out, /Set SANDBOX_TOKEN/);
  assert.match((await run(['claude'], { SANDBOX_TOKEN: 'sbx_x' })).out, /--sandbox https/);
});

test('connector: Sandbox serves it as an npm package', async () => {
  const { app } = await setup();
  const origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const res = await fetch(`${origin}/connect/sandbox-connect.tgz`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/gzip');
  const tar = gunzipSync(Buffer.from(await res.arrayBuffer()));
  const files: Record<string, { mode: number; body: string }> = {};
  for (let at = 0; at + 512 <= tar.length;) {
    const name = tar.toString('utf8', at, at + 100).replace(/\0.*$/s, '');
    if (!name) break;
    const size = parseInt(tar.toString('utf8', at + 124, at + 135), 8);
    const mode = parseInt(tar.toString('utf8', at + 100, at + 107), 8);
    files[name] = { mode, body: tar.toString('utf8', at + 512, at + 512 + size) };
    at += 512 + Math.ceil(size / 512) * 512;
  }
  assert.deepEqual(Object.keys(files).sort(), [
    'package/package.json',
    'package/sandbox-connect.mjs',
  ]);
  assert.equal(files['package/sandbox-connect.mjs'].body, readFileSync(CONNECTOR, 'utf8'));
  assert.equal(files['package/sandbox-connect.mjs'].mode, 0o755);
  const pkg = JSON.parse(files['package/package.json'].body);
  assert.equal(pkg.bin['sandbox-connect'], 'sandbox-connect.mjs');
});
