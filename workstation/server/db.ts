import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const schema = `
create table if not exists users (
  id text primary key, name text not null, color text not null, kind text not null,
  character text, owner_id text, space_id text, role text, created_at text not null
);
create table if not exists sessions (token text primary key, user_id text not null);
create table if not exists identities (subject text primary key, user_id text not null, email text);
create table if not exists invites (
  token text primary key, space_id text not null, created_by text not null, created_at text not null,
  expires_at text not null, revoked integer not null default 0, uses integer not null default 0
);
create table if not exists signin_links (
  token_hash text primary key, user_id text not null, expires_at text not null, used integer not null default 0
);
create table if not exists email_confirmations (
  token_hash text primary key, user_id text not null, email text not null, expires_at text not null,
  used integer not null default 0
);
create table if not exists spaces (
  id text primary key, kind text not null, name text not null, owner_id text not null, created_at text not null
);
create table if not exists members (
  space_id text not null, user_id text not null, role text not null, primary key (space_id, user_id)
);
create table if not exists resources (
  id text primary key, space_id text not null, parent_id text, kind text not null, title text not null,
  body text not null, visibility text not null, owner_id text not null, placement text, role text,
  deleted integer not null default 0, created_at text not null, updated_at text not null, updated_by text not null
);
create table if not exists revisions (
  id text primary key, resource_id text not null, title text not null, body text not null,
  author_id text not null, created_at text not null
);
create table if not exists conversations (
  id text primary key, kind text not null, space_id text, title text not null, resource_id text, created_at text not null
);
create table if not exists participants (
  conversation_id text not null, user_id text not null, primary key (conversation_id, user_id)
);
create table if not exists messages (
  id text primary key, conversation_id text not null, author_id text not null, text text not null,
  anchor text, addressed_to text, reply_to text, job_id text, approval_id text, runtime text, created_at text not null,
  delegated integer not null default 0
);
create index if not exists messages_by_conversation on messages (conversation_id, created_at);
create table if not exists jobs (
  id text primary key, agent_id text not null, space_id text not null, conversation_id text, kind text not null,
  status text not null, request text not null, target_resource_id text, runtime text not null, error text,
  created_at text not null, updated_at text not null
);
create table if not exists assignments (
  id text primary key, agent_id text not null, space_id text not null, conversation_id text not null,
  instruction text not null, created_by text not null, active integer not null, last_run_at text, created_at text not null
);
create table if not exists routines (
  id text primary key, agent_id text not null, space_id text not null, conversation_id text not null,
  instruction text not null, cadence text not null, weekday integer, time text not null,
  tz_offset integer not null, created_by text not null, last_run_at text, created_at text not null
);
create table if not exists agent_requests (
  id text primary key, space_id text not null, from_user text not null, from_agent text not null,
  to_user text not null, request text not null, status text not null, draft_id text, answer text,
  created_at text not null
);
create table if not exists approvals (
  id text primary key, job_id text not null, space_id text not null, agent_id text not null, proposal text not null,
  status text not null, decided_by text, result_resource_id text, created_at text not null
);
create table if not exists reads (
  user_id text not null, conversation_id text not null, last_read_at text not null, primary key (user_id, conversation_id)
);
create table if not exists placements (
  user_id text not null, resource_id text not null, placement text not null, primary key (user_id, resource_id)
);
create table if not exists channel_pins (
  conversation_id text not null, resource_id text not null, primary key (conversation_id, resource_id)
);
create table if not exists grants (
  resource_id text not null, user_id text not null, primary key (resource_id, user_id)
);
create table if not exists reactions (
  message_id text not null, user_id text not null, emoji text not null, primary key (message_id, user_id, emoji)
);
create table if not exists skills (
  id text primary key, space_id text not null, owner_id text not null, name text not null,
  description text not null, body text not null, deleted integer not null default 0, updated_at text not null
);
create table if not exists agent_skills (
  agent_id text not null, skill_id text not null, primary key (agent_id, skill_id)
);
create table if not exists goals (
  id text primary key, space_id text not null, title text not null, owner_id text, agent_id text, due text,
  done integer not null default 0, position integer not null, source_message_id text, created_by text not null,
  created_at text not null, resource_id text, initiative_id text, status text, link_id text
);
create table if not exists initiatives (
  id text primary key, space_id text not null, title text not null, detail text not null default '',
  owner_id text, due text, status text not null default 'active', position integer not null,
  created_by text not null, created_at text not null
);
create table if not exists usage (day text primary key, tokens integer not null);
create table if not exists provider_usage (
  day text not null, provider text not null, tokens integer not null, dollars real not null,
  primary key (day, provider)
);
create table if not exists passage_vectors (
  resource_id text not null, idx integer not null, stamp text not null, text text not null, vector blob not null,
  primary key (resource_id, idx)
);
create table if not exists connections (
  user_id text not null, provider text not null, account text not null, access text not null,
  refresh text, expires_at integer not null,
  primary key (user_id, provider)
);
create table if not exists github_installs (
  space_id text primary key, installation_id text not null, account text not null,
  installed_by text not null, installed_at text not null
);
create table if not exists github_items (
  resource_id text primary key, space_id text not null, url text not null, owner text not null,
  repo text not null, number integer not null, kind text not null, data text,
  synced_at text, error text
);
create table if not exists mcp_servers (
  id text primary key, space_id text not null, url text not null, catalog_id text, name text not null,
  auth text not null, added_by text not null, added_at text not null, access text, refresh text,
  expires_at integer, client_id text, client_secret text, token_endpoint text, resource text,
  status text not null, error text, tools text, checked_at text,
  unique (space_id, url)
);
create table if not exists watches (
  agent_id text not null, resource_id text not null, rule text not null, set_by text not null,
  last_state text, created_at text not null,
  primary key (agent_id, resource_id)
);
create table if not exists doc_states (
  resource_id text primary key, state blob not null, updated_at text not null
);
create table if not exists files (
  id text primary key, space_id text not null, resource_id text not null, key text not null,
  type text not null, bytes integer not null, created_by text not null, created_at text not null
);
create index if not exists files_by_resource on files (resource_id);
create table if not exists browser_states (
  space_id text primary key, state text not null, updated_at text not null
);
create table if not exists agent_usage (
  day text not null, scope text not null, key text not null, tokens integer not null,
  primary key (day, scope, key)
);
-- People's and spaces' own AI: keys sealed under AI_KEYS_SECRET (server/ai/), and every model call by who paid.
create table if not exists ai_keys (
  id text primary key, owner text not null, owner_id text not null, provider text not null,
  model text not null, secret text not null, hint text not null, via text not null,
  in_use integer not null default 0, daily_tokens integer, status text not null, error text,
  added_by text not null, added_at text not null, checked_at text, last_used_at text
);
create index if not exists ai_keys_by_owner on ai_keys (owner, owner_id);
create table if not exists ai_usage (
  day text not null, payer text not null, payer_id text not null, key_id text not null,
  agent_id text not null, space_id text not null, asker_id text not null, provider text not null,
  model text not null, tokens integer not null, dollars real not null, calls integer not null,
  primary key (day, payer, payer_id, key_id, agent_id, space_id, asker_id, provider, model)
);
create table if not exists agent_tokens (
  id text primary key, token_hash text not null unique, agent_id text not null, label text not null,
  created_at text not null, last_used_at text, revoked integer not null default 0
);
-- Outside agents: MCP sign-in clients, seats' activity and asks, and their webhooks.
create table if not exists oauth_clients (
  id text primary key, name text not null, redirect_uris text not null, created_at text not null
);
create table if not exists seat_activity (
  id integer primary key autoincrement, agent_id text not null, at text not null,
  tool text not null, wrote integer not null, ok integer not null,
  page_id text, chat_id text, space_id text, detail text not null default ''
);
create index if not exists seat_activity_agent on seat_activity (agent_id, id);
create table if not exists seat_ask_limits (
  agent_id text primary key, tokens_per_day integer not null, set_by text not null, set_at text not null
);
create table if not exists seat_edit_access (
  agent_id text primary key, direct integer not null, set_by text not null, set_at text not null
);
create table if not exists seat_private_folders (
  agent_id text primary key, space_id text not null, folder_id text not null,
  set_by text not null, set_at text not null
);
create table if not exists seat_asks (
  message_id text primary key, seat_id text not null, agent_id text not null,
  conversation_id text not null, thread_id text not null, created_at text not null, answer_id text
);
create index if not exists seat_asks_answer on seat_asks (answer_id);
create table if not exists agent_webhooks (
  id text primary key, agent_id text not null, token_id text not null, url text not null,
  secret text not null, created_at text not null, revoked integer not null default 0,
  last_status integer, last_error text, last_delivery_at text
);
create table if not exists agent_webhook_deliveries (
  id text primary key, webhook_id text not null, event_id text not null, type text not null,
  attempt integer not null, at text not null, status integer, error text, ms integer not null
);
create index if not exists agent_webhook_deliveries_by_hook on agent_webhook_deliveries (webhook_id, at);
`;

export type Db = DatabaseSync;

export function openDb(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('pragma journal_mode = wal; pragma foreign_keys = on;');
  db.exec(schema);
  // Added after the first databases were created; ignore the error where the column already exists.
  for (const column of [
    'purpose text',
    'instructions text',
    'retired integer not null default 0',
    'approvals text',
  ])
    try {
      db.exec(`alter table users add column ${column}`);
    } catch {
      // Already there.
    }
  for (const change of [
    'alter table resources add column style text',
    'alter table resources add column source text',
    'alter table resources add column archived integer not null default 0',
    'alter table resources add column pinned integer not null default 0',
    'alter table resources add column meta text',
    'alter table messages add column resolved integer not null default 0',
    'alter table messages add column embed text',
    'alter table messages add column sources text',
    'alter table messages add column context text',
    'alter table messages add column shared_from text',
    'alter table messages add column asked text',
    'alter table messages add column replies text',
    'alter table messages add column read text',
    'alter table messages add column used text',
    'alter table spaces add column deleted_at text',
    'alter table members add column visited_at text',
    'alter table goals add column resource_id text',
    'alter table goals add column initiative_id text',
    'alter table goals add column status text',
    'alter table goals add column link_id text',
  ])
    try {
      db.exec(change);
    } catch {
      // Already there.
    }
  return db;
}
