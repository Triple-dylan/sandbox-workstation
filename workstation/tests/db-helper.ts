import type { Row, Sql } from '../server/sql/index.ts';

/** The app's tables, on SQLite or Postgres (SQLite's own `sqlite_*` tables left out). */
export async function tableNames(sql: Sql): Promise<string[]> {
  const rows =
    sql.dialect === 'sqlite'
      ? await sql.all(
          `select name from sqlite_master where type = 'table' and name not like 'sqlite\\_%' escape '\\' order by name`,
        )
      : await sql.all(
          `select table_name as name from information_schema.tables where table_schema = current_schema() and table_type = 'BASE TABLE' order by table_name`,
        );
  return rows.map((r) => String(r.name));
}

/** Every row of every table, by table. Postgres's own `rowid` column is left out. */
export async function everyRow(sql: Sql): Promise<[table: string, rows: Row[]][]> {
  const out: [string, Row[]][] = [];
  for (const table of await tableNames(sql)) {
    const rows = await sql.all(`select * from ${table}`);
    for (const row of rows) delete row.rowid;
    out.push([table, rows]);
  }
  return out;
}

/** How many rows `table` has. */
export async function count(sql: Sql, table: string, where = '', ...args: string[]) {
  const row = await sql.get(`select count(*) as n from ${table} ${where}`, ...args);
  return Number(row!.n);
}
