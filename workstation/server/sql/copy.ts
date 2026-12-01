import type { SqliteDatabase } from './sqlite.ts';
import type { Sql, Value } from './index.ts';
import { EMBEDDING_DIMENSIONS } from './postgres-schema.ts';

/** Rows per insert statement; Postgres takes at most 65,535 values in one. */
const BATCH = 200;

export interface CopyReport {
  /** Rows copied, by table. */
  copied: Record<string, number>;
  /** Search vectors left behind because they are not 512 numbers long; they are made again. */
  skippedVectors: number;
}

/**
 * Copies every row of a SQLite database into an empty Postgres one (schema already up to date),
 * in one transaction: all of it lands or none does. Rows go in the order SQLite made them, so
 * Postgres's `rowid` keeps the same order. Search vectors become pgvector values.
 */
export async function copySqliteToPostgres(from: SqliteDatabase, to: Sql): Promise<CopyReport> {
  if (to.dialect !== 'postgres') throw new Error('The copy goes into Postgres');
  const tables = (
    from.prepare(`select name from sqlite_master where type = 'table' order by name`).all() as {
      name: string;
    }[]
  )
    .map((t) => t.name)
    // SQLite's own tables (sqlite_sequence keeps autoincrement counters) are not data.
    .filter((name) => !name.startsWith('sqlite_'));
  const report: CopyReport = { copied: {}, skippedVectors: 0 };
  await to.transaction(async (tx) => {
    for (const table of tables) {
      const target = new Set(
        (
          await tx.all(
            `select column_name from information_schema.columns where table_schema = current_schema() and table_name = ?`,
            table,
          )
        ).map((r) => String(r.column_name)),
      );
      if (!target.size) throw new Error(`Postgres has no ${table} table; update the schema first`);
      if (await tx.get(`select 1 from ${table} limit 1`))
        throw new Error(
          `Postgres already has rows in ${table}; the copy only goes into an empty database`,
        );
    }
    for (const table of tables) {
      const columns = (
        from.prepare(`select name from pragma_table_info(?)`).all(table) as { name: string }[]
      ).map((c) => c.name);
      const vectors = table === 'passage_vectors';
      const names = vectors ? columns.map((c) => (c === 'vector' ? 'embedding' : c)) : columns;
      const placeholders = names.map((n) => (n === 'embedding' ? 'cast(? as vector)' : '?'));
      const rows = from.prepare(`select * from ${table} order by rowid`).all() as Record<
        string,
        Value
      >[];
      let copied = 0;
      for (let start = 0; start < rows.length; start += BATCH) {
        const values: Value[] = [];
        let count = 0;
        for (const row of rows.slice(start, start + BATCH)) {
          const out = columns.map((c) => row[c] ?? null);
          if (vectors) {
            const i = columns.indexOf('vector');
            const bytes = row.vector as Uint8Array;
            const v = new Float32Array(
              bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
            );
            if (v.length !== EMBEDDING_DIMENSIONS) {
              report.skippedVectors++;
              continue;
            }
            out[i] = `[${Array.from(v).join(',')}]`;
          }
          values.push(...out);
          count++;
        }
        if (!count) continue;
        await tx.run(
          `insert into ${table} (${names.join(', ')}) values ${Array.from(
            { length: count },
            () => `(${placeholders.join(', ')})`,
          ).join(', ')}`,
          ...values,
        );
        copied += count;
      }
      report.copied[table] = copied;
      // An identity column given its values by the copy carries on counting after the largest.
      for (const { column_name } of await tx.all(
        `select column_name from information_schema.columns where table_schema = current_schema() and table_name = ? and is_identity = 'YES'`,
        table,
      ))
        if (columns.includes(String(column_name)) && copied)
          await tx.get(
            `select setval(pg_get_serial_sequence(?, ?), (select max(${column_name}) from ${table}))`,
            table,
            String(column_name),
          );
    }
  });
  return report;
}

/**
 * Copies every row of a Postgres database into a SQLite one whose schema is already made
 * (`openDb`): the reverse of `copySqliteToPostgres`, for nightly backups. It reads one snapshot
 * of Postgres, so the copy is consistent while the app keeps writing. Rows go in Postgres's
 * `rowid` order, and search vectors go back to the bytes SQLite keeps, so the file is the same as
 * a SQLite server's own backup and `npm run db:copy` puts it back into an empty Postgres.
 */
export async function copyPostgresToSqlite(from: Sql, to: SqliteDatabase): Promise<CopyReport> {
  if (from.dialect !== 'postgres') throw new Error('The copy comes from Postgres');
  const tables = (
    to.prepare(`select name from sqlite_master where type = 'table' order by name`).all() as {
      name: string;
    }[]
  )
    .map((t) => t.name)
    .filter((name) => !name.startsWith('sqlite_'));
  const report: CopyReport = { copied: {}, skippedVectors: 0 };
  await from.transaction(async (tx) => {
    // One snapshot for every table, and nothing written.
    await tx.exec('set transaction isolation level repeatable read, read only');
    to.exec('begin');
    try {
      for (const table of tables) {
        const source = new Set(
          (
            await tx.all(
              `select column_name from information_schema.columns where table_schema = current_schema() and table_name = ?`,
              table,
            )
          ).map((r) => String(r.column_name)),
        );
        if (!source.size)
          throw new Error(`Postgres has no ${table} table; update the schema first`);
        const columns = (
          to.prepare(`select name from pragma_table_info(?)`).all(table) as { name: string }[]
        )
          .map((c) => c.name)
          .filter((c) => source.has(c));
        const embedding = table === 'passage_vectors' && source.has('embedding');
        const picked = [
          ...columns,
          ...(embedding ? ['cast(embedding as text) as embedding_text'] : []),
          'rowid as copy_rowid',
        ];
        const insert = to.prepare(
          `insert into ${table} (${columns.join(', ')}) values (${columns.map(() => '?').join(', ')})`,
        );
        let copied = 0;
        let after = -1;
        for (;;) {
          const rows = await tx.all(
            `select ${picked.join(', ')} from ${table} where rowid > ? order by rowid limit ?`,
            after,
            BATCH,
          );
          for (const row of rows) {
            if (embedding && row.embedding_text != null)
              row.vector = new Uint8Array(
                new Float32Array(JSON.parse(String(row.embedding_text)) as number[]).buffer,
              );
            if (embedding && row.vector == null) {
              report.skippedVectors++;
              continue;
            }
            insert.run(...columns.map((c) => row[c] ?? null));
            copied++;
          }
          if (rows.length < BATCH) break;
          after = Number(rows[rows.length - 1].copy_rowid);
        }
        report.copied[table] = copied;
      }
      to.exec('commit');
    } catch (error) {
      to.exec('rollback');
      throw error;
    }
  });
  return report;
}
