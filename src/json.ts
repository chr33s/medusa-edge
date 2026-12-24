import type { Json, JsonObject } from "./types.ts"

export function parseJson(text: string): Json {
  // oxlint-disable-next-line typescript/no-unsafe-return -- JSON.parse returns Json
  return JSON.parse(text)
}

export const isObject = (v: Json | undefined): v is JsonObject =>
  typeof v === "object" && v !== null && !Array.isArray(v)

export function stored<T>(text: string): T {
  // oxlint-disable-next-line typescript/no-unsafe-return -- trusted projection payload written by write.ts
  return JSON.parse(text)
}
