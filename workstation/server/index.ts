import { networkInterfaces } from 'node:os';
import { loadEnv } from './env.ts';
import { createApp } from './app.ts';
import { storageFor, storageWarning } from './storage.ts';
import { backupOptions, postgresBackupOptions, scheduleBackups } from './backup.ts';
import { applyPendingRestore } from './restore.ts';
import { databaseTarget, describeDatabase } from './database.ts';
import { isPostgresUrl } from './sql/index.ts';

loadEnv();
const port = Number(process.env.PORT ?? 4174);
const host = process.env.HOST ?? '127.0.0.1';
// DATABASE_URL (postgres://…) puts the data in Postgres; otherwise it is a SQLite file.
const database = databaseTarget(process.env);
const onPostgres = isPostgresUrl(database);
// A backup staged with `npm run restore` goes in place before the database is opened (SQLite only).
if (!onPostgres) applyPendingRestore(database);
const app = await createApp({
  database,
  staticDir: process.env.STATIC === 'off' ? null : undefined,
});
// Nightly copies of the database (see server/backup.ts): a SQLite file's go beside it, and
// Postgres's go into BACKUP_DIR or beside WORKSTATION_DB (the volume, in the Docker image).
const backups = onPostgres
  ? scheduleBackups(app.store.sql, postgresBackupOptions(process.env))
  : scheduleBackups(database, backupOptions(database, process.env));

app.server.listen(port, host, () => {
  const address = app.server.address();
  const actual = typeof address === 'object' && address ? address.port : port;
  console.log(`Sandbox listening on http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actual}`);
  if (host === '0.0.0.0')
    for (const nets of Object.values(networkInterfaces()))
      for (const net of nets ?? [])
        if (net.family === 'IPv4' && !net.internal)
          console.log(`  on your network: http://${net.address}:${actual}`);
  console.log(
    `Agents: ${app.runtime.label}${app.runtime.model ? ` (${app.runtime.model})` : ''}${app.runtime.fallback ? `, ${app.runtime.fallback} if OpenAI is unavailable` : ''}. Data: ${describeDatabase(database)}`,
  );
  const warning = storageWarning(database, storageFor(database));
  if (warning) console.warn(warning);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => {
    backups.stop();
    app.close().finally(() => process.exit(0));
  });
