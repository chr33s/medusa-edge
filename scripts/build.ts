import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

const root = path.resolve(import.meta.dirname, "..")
const dist = path.join(root, "dist"),
  server = path.join(root, ".medusa", "server")
for (const d of [dist, server]) {
  fs.rmSync(d, { recursive: true, force: true })
}

execFileSync(
  process.execPath,
  [path.join(root, "node_modules", "tsrs", "bin", "tsrs"), "-p", path.join(root, "tsconfig.build.json")],
  { stdio: "inherit" },
)
fs.chmodSync(path.join(dist, "cli.js"), 0o755)
// Rewrite relative .ts specifiers in emitted .d.ts files to .js.
for (const f of fs.readdirSync(dist, { recursive: true, encoding: "utf8" }).filter(f => f.endsWith(".d.ts"))) {
  const file = path.join(dist, f)
  fs.writeFileSync(
    file,
    fs.readFileSync(file, "utf8").replaceAll(/(from\s+["'])(\.{1,2}\/[^"']+)\.ts(["'])/g, "$1$2.js$3"),
  )
}

const written: Array<string> = []
const copy = (rel: string) => {
  for (const e of fs.readdirSync(path.join(dist, "plugin", rel), { withFileTypes: true })) {
    const f = path.join(rel, e.name)
    if (e.isDirectory()) {
      copy(f)
      continue
    }
    if (!e.name.endsWith(".js")) {
      continue
    }
    const from = path.join(dist, "plugin", f),
      to = path.join(server, "src", f)
    const src = fs
      .readFileSync(from, "utf8")
      .replaceAll(/(from\s+")(\.{1,2}\/[^"]+)(")/g, (_, a: string, spec: string, b: string) => {
        const rel = path
          .relative(path.dirname(to), path.resolve(path.dirname(from), spec))
          .split(path.sep)
          .join("/")
        return a + (rel.startsWith(".") ? rel : "./" + rel) + b
      })
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.writeFileSync(to, src)
    written.push(path.relative(root, to))
  }
}
for (const dir of ["subscribers", "jobs", "api"]) {
  copy(dir)
}
console.log(`dist: ${fs.readdirSync(dist).sort().join(", ")}\nplugin: ${written.join(", ")}`)
