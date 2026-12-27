import {
  claimSweep,
  notSeenSince,
  productsInChannels,
  productsInCollections,
  readState,
  takeSeq,
  writeProducts,
  writeReference,
  writeState,
  writeStock,
} from "./write.ts"
import { isObject } from "./json.ts"
import type { Json, JsonObject, ProductRecord, ReferenceRow, StockRow } from "./types.ts"

const STATE_KEYS = new Set(["sweep", "sweep-running", "price-list-checked"])

export class BadRequest extends Error {
  readonly status = 400
}
export const isBadRequest = (e: unknown): e is BadRequest =>
  typeof e === "object" &&
  e !== null &&
  "status" in e &&
  e.status === 400 &&
  "message" in e &&
  typeof e.message === "string"
const bad = (m: string): never => {
  throw new BadRequest(m)
}
const seqOf = (a: JsonObject) => {
  const v = a.seq
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : bad("seq must be a positive integer")
}
const list = (a: JsonObject, k: string): Array<Json> => {
  const v = a[k]
  return Array.isArray(v) ? v : bad(`${k}: expected a list`)
}
const strings = (a: JsonObject, k: string) => {
  const l = list(a, k)
  return l.every((x): x is string => typeof x === "string") ? l : bad(`${k}: expected a list of ids`)
}
const records = <T>(a: JsonObject, k: string): Array<T> => {
  const l = list(a, k)
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- signed payload produced by the plugin
  return l.every(isObject) ? (l as Array<T>) : bad(`${k}: expected a list of objects`)
}
const stateKey = (a: JsonObject) => {
  const k = a.key
  return typeof k === "string" && STATE_KEYS.has(k) ? k : bad(`state key not allowed: ${String(k)}`)
}

export type OpResult = Json | Awaited<ReturnType<typeof writeProducts>>
export const OPS: Record<string, (db: D1Database, a: JsonObject) => Promise<{ result: OpResult; changes?: boolean }>> =
  {
    seq: async db => ({ result: await takeSeq(db) }),
    products: async (db, a) => {
      const r = await writeProducts(db, {
        seq: seqOf(a),
        ids: strings(a, "ids"),
        records: records<ProductRecord>(a, "records"),
      })
      return { result: r, changes: r.changed.length + r.removed.length > 0 }
    },
    stock: async (db, a) => {
      const changes = await writeStock(db, {
        seq: seqOf(a),
        variantIds: strings(a, "variantIds"),
        rows: records<StockRow>(a, "rows"),
      })
      return { result: null, changes }
    },
    claimSweep: async (db, a) => {
      const id = typeof a.id === "string" && a.id ? a.id : bad("id must be a non-empty string")
      const force = Boolean(a.force)
      const staleMs =
        typeof a.staleMs === "number" && Number.isFinite(a.staleMs) && a.staleMs > 0
          ? a.staleMs
          : bad("staleMs must be a positive number")
      return { result: await claimSweep(db, { id, force, staleMs }) }
    },
    reference: async (db, a) => {
      const n = await writeReference(db, records<ReferenceRow>(a, "rows"), a.seq === undefined ? undefined : seqOf(a))
      return { result: n, changes: n > 0 }
    },
    notSeenSince: async (db, a) => ({ result: await notSeenSince(db, seqOf(a)) }),
    productsInChannels: async (db, a) => ({ result: await productsInChannels(db, strings(a, "ids")) }),
    productsInCollections: async (db, a) => ({ result: await productsInCollections(db, strings(a, "ids")) }),
    readState: async (db, a) => ({ result: (await readState(db, stateKey(a))) ?? null }),
    writeState: async (db, a) => {
      await writeState(db, stateKey(a), a.value ?? null)
      return { result: null }
    },
  }

export async function runOps(
  db: D1Database,
  ops: Json | undefined,
  onChange?: () => void,
): Promise<{ results: Array<OpResult>; changes: boolean }> {
  if (!Array.isArray(ops) || !ops.length || ops.length > 100) {
    return bad("ops: 1 to 100 of them")
  }
  const plan: Array<{
    run: (db: D1Database, a: JsonObject) => Promise<{ result: OpResult; changes?: boolean }>
    arg: JsonObject
  }> = []
  for (const o of ops) {
    if (!isObject(o)) {
      return bad("an op must be an object")
    }
    const op = o.op
    const run = typeof op === "string" && Object.hasOwn(OPS, op) ? OPS[op] : undefined
    if (!run) {
      return bad(`unknown op ${String(op)}`)
    }
    plan.push({ run, arg: o })
  }
  const results: Array<OpResult> = []
  let changes = false
  try {
    for (const { run, arg } of plan) {
      const r = await run(db, arg)
      results.push(r.result)
      changes ||= Boolean(r.changes)
    }
  } finally {
    // The version has moved already: each write bumps it in the batch that commits its data.
    if (changes) {
      onChange?.()
    }
  }
  return { results, changes }
}
