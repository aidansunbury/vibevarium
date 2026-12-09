# `@vibevarium/cli`

Two entrypoints exist in this package:

1. **Dynamic CLI (`src/dynamic.ts` — the real published `vibevarium` binary):**
   Discovers apps and MCP tools dynamically from the control plane (`/directory`,
   `/apps`, `/provisioning`, `/previews`). Built into standalone release binaries
   by `scripts/build.ts`.
2. **Composed CLI (`src/composed.ts` / `src/main.ts` — local workspace dev/test fixture):**
   Statically imports the local `@vibevarium/template` tickets fixture to exercise
   compile-time `toCli` composition in `scripts/demo.ts`. It is never shipped in
   release binaries.
