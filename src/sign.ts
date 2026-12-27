export const TIMESTAMP = "x-medusa-edge-timestamp"
export const SIGNATURE = "x-medusa-edge-signature"
/** Names the visitor a server asks for: see visitorHeaders. */
export const VISITOR = "x-medusa-edge-visitor"
export const MAX_SKEW_S = 300
export const MIN_SECRET = 32
const HEX64 = /^[0-9a-f]{64}$/i
const enc = new TextEncoder()

const usable = (secret: unknown): secret is string => typeof secret === "string" && secret.length >= MIN_SECRET

let cachedKey: { secret: string; key: Promise<CryptoKey> } | undefined

async function hmac(secret: string, data: Uint8Array | string): Promise<string> {
  if (cachedKey?.secret !== secret) {
    cachedKey = {
      secret,
      key: crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
    }
  }
  const bytes = typeof data === "string" ? enc.encode(data) : data
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await cachedKey.key, bytes))
  return Array.from(sig, b => b.toString(16).padStart(2, "0")).join("")
}

function same(a: string, b: string) {
  if (a.length !== b.length) {
    return false
  }
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

export function verifyHeaders(
  headers: { get(name: string): string | null },
  now = Date.now(),
): { ts: string; sig: string } | undefined {
  const ts = headers.get(TIMESTAMP),
    sig = headers.get(SIGNATURE)
  if (!ts || !sig || !/^\d{1,12}$/.test(ts) || !HEX64.test(sig) || Math.abs(now / 1000 - Number(ts)) > MAX_SKEW_S) {
    return undefined
  }
  return { ts, sig: sig.toLowerCase() }
}

export async function sign(secret: string, body: string, now = Date.now()): Promise<Record<string, string>> {
  if (!usable(secret)) {
    throw new Error(`medusa-edge: the secret must be at least ${MIN_SECRET} characters`)
  }
  const ts = String(Math.floor(now / 1000))
  return { [TIMESTAMP]: ts, [SIGNATURE]: await hmac(secret, `${ts}.${body}`) }
}

/** For a server that asks the read API for a visitor: the visitor's address, signed, so the read limit counts each visitor apart. */
export const visitorHeaders = async (secret: string, address: string): Promise<Record<string, string>> => ({
  [VISITOR]: address,
  ...(await sign(secret, `visitor:${address}`)),
})

export async function verifyBytes(
  secret: string | undefined,
  body: Uint8Array,
  headers: { get(name: string): string | null },
  now = Date.now(),
) {
  if (!usable(secret)) {
    return false
  }
  const parsed = verifyHeaders(headers, now)
  if (!parsed) {
    return false
  }
  const prefix = enc.encode(`${parsed.ts}.`)
  const payload = new Uint8Array(prefix.byteLength + body.byteLength)
  payload.set(prefix, 0)
  payload.set(body, prefix.byteLength)
  return same(parsed.sig, await hmac(secret, payload))
}

export async function verify(
  secret: string | undefined,
  body: string,
  headers: { get(name: string): string | null },
  now = Date.now(),
) {
  if (!usable(secret)) {
    return false
  }
  const parsed = verifyHeaders(headers, now)
  if (!parsed) {
    return false
  }
  return same(parsed.sig, await hmac(secret, `${parsed.ts}.${body}`))
}
