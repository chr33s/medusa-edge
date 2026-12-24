import test from "node:test"
import assert from "node:assert"
import { TIMESTAMP, sign, verify } from "../src/sign.ts"

const SECRET = "s".repeat(32),
  headers = (h: Record<string, string>) => new Headers(h)

test("a signed body verifies; changed, late, unsigned or under another secret it doesn't", async () => {
  const body = JSON.stringify({ ops: [{ op: "seq" }] }),
    now = 1_800_000_000_000
  const h = await sign(SECRET, body, now)
  assert.equal(await verify(SECRET, body, headers(h), now), true)
  assert.equal(await verify(SECRET, body, headers(h), now + 299_000), true, "within 5 minutes")
  assert.equal(await verify(SECRET, body, headers(h), now + 301_000), false, "too old")
  assert.equal(await verify(SECRET, body, headers(h), now - 301_000), false, "from the future")
  assert.equal(await verify(SECRET, body + " ", headers(h), now), false, "body changed")
  assert.equal(await verify("t".repeat(32), body, headers(h), now), false, "another secret")
  assert.equal(await verify(SECRET, body, headers({}), now), false, "unsigned")
  assert.equal(await verify(SECRET, body, headers({ ...h, [TIMESTAMP]: "1e9" }), now), false, "not a timestamp")
  assert.equal(await verify(undefined, body, headers(h), now), false, "no secret configured")
})

test("a short secret is refused when signing and never verifies", async () => {
  await assert.rejects(sign("short", "{}"), /at least 32/)
  const h = await sign(SECRET, "{}")
  assert.equal(await verify("short", "{}", headers(h)), false)
})
