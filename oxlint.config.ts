import cloudflare from "@cloudflare/oxlint-config"
import { defineConfig } from "oxlint"

const testRules =
  cloudflare.overrides?.find(o => o.files.some(f => f.includes("{test,spec,integration,e2e}")))?.rules ?? {}

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  ignorePatterns: [...cloudflare.ignorePatterns, "dist/**", ".medusa/**"],
  overrides: [
    {
      files: ["test/**/*.ts"],
      rules: {
        ...testRules,
        "typescript/no-floating-promises": [
          "error",
          { allowForKnownSafeCalls: [{ from: "package", name: ["test", "describe", "it"], package: "node:test" }] },
        ],
      },
    },
  ],
})
