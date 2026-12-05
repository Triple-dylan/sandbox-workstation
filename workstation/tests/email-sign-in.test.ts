import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp, type GoogleAccount } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import { resendMailer, selectMailer, type Email, type Mailer } from '../server/email.ts';

const opened: Awaited<ReturnType<typeof createApp>>[] = [];
afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

/** A mailer that keeps what it was asked to send, so tests can open the links. */
function outbox() {
  const sent: Email[] = [];
  const mailer: Mailer = { id: 'log', send: async (email) => void sent.push(email) };
  return { sent, mailer };
}

async function start(env: NodeJS.ProcessEnv = {}, mailer?: Mailer | null) {
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
    env: { SIGN_IN: 'invite', PUBLIC_URL: 'https://sandbox.test', ...env },
    mailer,
    verifyGoogle: async (credential): Promise<GoogleAccount> => ({
      subject: `sub-${credential}`,
      name: credential,
      email: `${credential.toLowerCase()}@example.com`,
      verified: true,
    }),
  });
  opened.push(app);
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const client = (ip = '10.0.0.1') => {
    let jar = '';
    return async (path: string, body?: unknown, method?: string) => {
      const res = await fetch(base + path, {
        method: method ?? (body === undefined ? 'GET' : 'POST'),
        headers: {
          'content-type': 'application/json',
          'x-workstation': '1',
          'x-forwarded-for': ip,
          cookie: jar,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const set = res.headers.get('set-cookie');
      if (set) jar = set.split(';')[0];
      return { status: res.status, data: (await res.json().catch(() => ({}))) as any };
    };
  };
  return { app, client };
}

const tokenIn = (email: Email, param: string) => {
  const match = email.text.match(new RegExp(`https://sandbox\\.test/\\?${param}=([\\w%-]+)`));
  assert.ok(match, `a ${param} link on PUBLIC_URL`);
  return decodeURIComponent(match[1]);
};

test('email sign-in: a link to a known address signs in once; an unknown address gets the same answer and no email', async () => {
  const { sent, mailer } = outbox();
  const { app, client } = await start({ GOOGLE_CLIENT_ID: 'id' }, mailer);
  const laptop = client();
  assert.equal((await laptop('/api/auth/google', { credential: 'Maya' })).status, 200);
  assert.equal((await laptop('/api/config')).data.emailSignIn, true);

  // The phone was lost; a new browser asks for a link. Case and spaces don't matter.
  const phone = client('10.0.0.2');
  const known = await phone('/api/auth/email', { email: '  MAYA@example.com ' });
  const unknown = await phone('/api/auth/email', { email: 'nobody@example.com' });
  assert.deepEqual(known, { status: 200, data: { ok: true } });
  assert.deepEqual(unknown, known, 'the answer never says whether an address has an account');
  await app.mailed();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'maya@example.com');
  const token = tokenIn(sent[0], 'signin');

  assert.equal((await phone('/api/join', { signin: token })).status, 200);
  assert.equal((await phone('/api/snapshot')).data.me.name, 'Maya');
  // Single use, and the database keeps only its hash.
  assert.equal((await client('10.0.0.3')('/api/join', { signin: token })).status, 403);
  const rows = await app.store.sql.all('select token_hash from signin_links');
  assert.ok(rows.every((r) => r.token_hash !== token));
  assert.equal((await phone('/api/auth/email', { email: 'not an address' })).status, 400);
});

test('email sign-in: links expire after fifteen minutes', async () => {
  const { sent, mailer } = outbox();
  const { app, client } = await start({ GOOGLE_CLIENT_ID: 'id' }, mailer);
  await client()('/api/auth/google', { credential: 'Sam' });
  await client()('/api/auth/email', { email: 'sam@example.com' });
  await app.mailed();
  const token = tokenIn(sent[0], 'signin');
  const row = await app.store.sql.get('select expires_at from signin_links');
  const minutes = (Date.parse(String(row!.expires_at)) - Date.now()) / 60_000;
  assert.ok(minutes > 14 && minutes <= 15, `expires in ${minutes} minutes`);
  await app.store.sql.run('update signin_links set expires_at = ?', new Date(0).toISOString());
  assert.equal((await client()('/api/join', { signin: token })).status, 403);
});

test('email sign-in: limited per address and per network address, alike for known and unknown addresses', async () => {
  const { sent, mailer } = outbox();
  const { app, client } = await start({ GOOGLE_CLIENT_ID: 'id' }, mailer);
  await client()('/api/auth/google', { credential: 'Maya' });
  // Five an hour per address, from any number of networks.
  for (let i = 0; i < 5; i++)
    assert.equal(
      (await client(`10.1.0.${i}`)('/api/auth/email', { email: 'maya@example.com' })).status,
      200,
    );
  const sixth = await client('10.1.0.9')('/api/auth/email', { email: 'maya@example.com' });
  assert.equal(sixth.status, 400);
  assert.match(sixth.data.error, /Too many emails/);
  for (let i = 0; i < 5; i++)
    await client(`10.2.0.${i}`)('/api/auth/email', { email: 'ghost@example.com' });
  assert.deepEqual(
    await client('10.2.0.9')('/api/auth/email', { email: 'ghost@example.com' }),
    sixth,
    'an unknown address is limited the same way',
  );
  // Twenty an hour from one network address, whatever addresses it asks for.
  const one = client('10.3.0.1');
  for (let i = 0; i < 20; i++)
    assert.equal((await one('/api/auth/email', { email: `p${i}@example.com` })).status, 200);
  assert.equal((await one('/api/auth/email', { email: 'p99@example.com' })).status, 400);
  await app.mailed();
  assert.equal(sent.length, 5);
});

test('email sign-in: someone who joined by invite confirms an address in Settings, then signs in with it', async () => {
  const { sent, mailer } = outbox();
  const { app, client } = await start({ ACCESS_CODE: 'first-in' }, mailer);
  const dylan = client();
  await dylan('/api/join', { name: 'Dylan', code: 'first-in' });
  assert.deepEqual((await dylan('/api/me/emails')).data, { available: true, emails: [] });
  assert.equal((await dylan('/api/me/emails', { email: 'nope' })).status, 400);
  assert.deepEqual((await dylan('/api/me/emails', { email: 'Dylan@Example.com' })).data, {
    ok: true,
    email: 'dylan@example.com',
  });
  // Not usable until the link is opened.
  await client('10.0.0.5')('/api/auth/email', { email: 'dylan@example.com' });
  await app.mailed();
  assert.equal(sent.length, 1);
  const confirm = tokenIn(sent[0], 'confirm-email');
  // The link works in any browser, signed in or not, once.
  const other = client('10.0.0.6');
  assert.deepEqual((await other('/api/auth/confirm-email', { token: confirm })).data, {
    email: 'dylan@example.com',
  });
  assert.equal((await other('/api/auth/confirm-email', { token: confirm })).status, 403);
  assert.deepEqual((await dylan('/api/me/emails')).data.emails, [
    { email: 'dylan@example.com', from: 'confirmed' },
  ]);
  // Opening it did not sign that browser in.
  assert.equal((await other('/api/snapshot')).status, 401);

  await other('/api/auth/email', { email: 'dylan@example.com' });
  await app.mailed();
  assert.equal(sent.length, 2);
  assert.equal((await other('/api/join', { signin: tokenIn(sent[1], 'signin') })).status, 200);
  assert.equal((await other('/api/snapshot')).data.me.name, 'Dylan');

  // Someone else cannot take an address that already signs in to an account.
  const maya = client('10.0.0.7');
  const invite = (
    await dylan('/api/invites', { spaceId: (await dylan('/api/projects', { name: 'L' })).data.id })
  ).data;
  await maya('/api/join', { name: 'Maya', invite: invite.token });
  await maya('/api/me/emails', { email: 'dylan@example.com' });
  const res = await maya('/api/auth/confirm-email', { token: tokenIn(sent[2], 'confirm-email') });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /another account/);

  // Removing it stops sign-in links to it.
  assert.equal((await dylan('/api/me/emails', undefined, 'DELETE')).status, 200);
  await client('10.0.0.8')('/api/auth/email', { email: 'dylan@example.com' });
  await app.mailed();
  assert.equal(sent.length, 3);
});

test('email sign-in: with no mailer it is hidden and refused', async () => {
  const { client } = await start({}, null);
  const anyone = client();
  assert.equal((await anyone('/api/config')).data.emailSignIn, false);
  assert.equal((await anyone('/api/auth/email', { email: 'a@example.com' })).status, 404);
});

test('email sign-in: Resend in production, the log in development, nothing in production without a key', async () => {
  assert.equal(selectMailer({ NODE_ENV: 'production' }), null);
  assert.equal(selectMailer({})?.id, 'log');
  assert.equal(
    selectMailer({ NODE_ENV: 'production', RESEND_API_KEY: 'k' }),
    null,
    'needs EMAIL_FROM',
  );
  assert.equal(
    selectMailer({ NODE_ENV: 'production', RESEND_API_KEY: 'k', EMAIL_FROM: 'a@b.c' })?.id,
    'resend',
  );
  // Without PUBLIC_URL, links would be built on the Host header a requester controls: email is off.
  const { client } = await start({
    NODE_ENV: 'production',
    RESEND_API_KEY: 'k',
    EMAIL_FROM: 'a@b.c',
    PUBLIC_URL: '',
  });
  assert.equal((await client()('/api/config')).data.emailSignIn, false);

  const calls: { url: string; init: RequestInit }[] = [];
  const fake = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response('{"id":"x"}', { status: 200 });
  }) as unknown as typeof fetch;
  await resendMailer('re_test', 'Sandbox <signin@sandbox.test>', fake).send({
    to: 'maya@example.com',
    subject: 's',
    text: 't',
    html: 'h',
  });
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.equal((calls[0].init.headers as Record<string, string>).authorization, 'Bearer re_test');
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
    from: 'Sandbox <signin@sandbox.test>',
    to: ['maya@example.com'],
    subject: 's',
    text: 't',
    html: 'h',
  });
  const refusing = (async () =>
    new Response('domain not verified', { status: 403 })) as unknown as typeof fetch;
  await assert.rejects(
    resendMailer('re_test', 'x@y.z', refusing).send({
      to: 'a@b.c',
      subject: '',
      text: '',
      html: '',
    }),
    /Resend refused the email \(403\): domain not verified/,
  );
});
