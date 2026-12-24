import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { SQLInputValue, SQLOutputValue } from "node:sqlite"

type Row = Record<string, SQLOutputValue>
type Result = { results: Array<Row>; meta: { changes: number } }
interface Bound {
  run(): Promise<Result>
  all(): Promise<Result>
  now(): Result
  first(c?: string): Promise<Row | SQLOutputValue | null>
}

export function d1(): D1Database {
  const sqlite = new DatabaseSync(":memory:")
  const dir = path.join(import.meta.dirname, "..", "migrations")
  for (const f of fs
    .readdirSync(dir)
    .filter(f => f.endsWith(".sql"))
    .sort()) {
    sqlite.exec(fs.readFileSync(path.join(dir, f), "utf8"))
  }
  const prepare = (sql: string) => {
    const run = (args: Array<SQLInputValue>): Result => {
      const named = Object.fromEntries(args.map((a, i) => [`?${i + 1}`, a])),
        s = sqlite.prepare(sql)
      const results = /\?\d/.test(sql) ? s.all(named) : s.all(...args)
      return { results, meta: { changes: Number(sqlite.prepare("SELECT changes() n").get()?.n) } }
    }
    const bound = (args: Array<SQLInputValue>): Bound => ({
      run: async () => run(args),
      all: async () => run(args),
      now: () => run(args),
      first: async c => {
        const r = run(args).results[0]
        return r ? (c ? r[c] : r) : null
      },
    })
    return { bind: (...args: Array<SQLInputValue>) => bound(args), ...bound([]) }
  }
  const db = {
    prepare,
    async batch(list: Array<Bound>) {
      sqlite.exec("BEGIN")
      try {
        const r = list.map(s => s.now())
        sqlite.exec("COMMIT")
        return r
      } catch (error) {
        sqlite.exec("ROLLBACK")
        throw error
      }
    },
    withSession: () => db,
    getBookmark: () => "bookmark",
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion, quality/no-chained-type-assertions -- a shim: as much of D1 as medusa-edge uses
  return db as unknown as D1Database
}
