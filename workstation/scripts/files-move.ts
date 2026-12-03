// Moves pictures still kept inline in the database (data: URLs) into the file store, leaving a
// pointer in each page. Uses the same settings as the server: DATABASE_URL or WORKSTATION_DB for
// the data, and the S3_* variables (or FILES_DIR, or files/ beside the database) for the files.
//   npm run files:move
// Safe to run again, and while the server runs: a page changed meanwhile is left for the next run.
import { loadEnv } from '../server/env.ts';
import { databaseTarget, describeDatabase } from '../server/database.ts';
import { fileStoreFor } from '../server/files.ts';
import { openSql } from '../server/sql/open.ts';
import { Store } from '../server/store.ts';

loadEnv();
const database = databaseTarget(process.env);
const files = fileStoreFor(process.env, database);
console.log(`Data: ${describeDatabase(database)}. Files: ${files.kind}, ${files.where}.`);
const sql = await openSql(database);
try {
  const store = await Store.open(sql, { files });
  const moved = await store.moveInlineFiles((line) => console.log(line));
  console.log(
    `Moved ${moved.pages} picture(s) and ${moved.revisions} earlier version(s), ${(moved.bytes / 1024 / 1024).toFixed(1)} MB.`,
  );
} finally {
  await sql.close();
}
