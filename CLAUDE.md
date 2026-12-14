@AGENTS.md

Describe changes in plain language in commit messages.

## Local commands

- Use Node.js 20 or newer. See [CONTRIBUTING.md](CONTRIBUTING.md) for the local install command and maintainer release workflow.
- Run `npm run typecheck` to check TypeScript or `npm run build` to compile the library to `dist/` and bundle the browser conformance demo.
- Run one test file with `npm test -- src/docs-claims-guard.test.ts`, substituting the relevant test path. Vitest discovers `*.test.ts` under `src/` and `bench/`. The conformance `*.spec.ts` files are imported by tests.
- The full project check is `npm run check`. It typechecks, builds, then runs the test suite because the README snippet tests use the built package.

## Code map

- `src/index.ts` is the library entry point. The memory store implementations are in `src/in-memory-store.ts`, `src/sqlite-memory-store.ts`, and `src/postgres-memory-store.ts`.
- `bin/` holds the executable entry points. The CLI implementation is in `src/cli.ts`, and the MCP and HTTP server implementations are in `src/mcp/`.
- `src/conformance/` holds the export conformance tools. The AI SDK, LangChain, and Mastra adapters are in `src/integrations/`.
