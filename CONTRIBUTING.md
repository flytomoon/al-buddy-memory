# Contributing

Thank you. Three kinds of contribution are most useful right now, in this order:

1. **A conformance adapter for your export shape** — see docs/SCORING.md "Adding an adapter".
   Hand-written fixtures only; never copy another project's files into this repo.
2. **A benchmark objection, or a policy objection** — open an issue with the "Scoring objection"
   template. If a rule is wrong it changes in the open (docs/SCORING.md, docs/policies/), with a
   test wherever one is possible.
3. **A backend** — implement `MemoryStore` and make `src/memory-store-conformance.spec.ts`
   pass against it. That suite is the contract.

## Ground rules

- For a quiet local install, run `bash -o pipefail -c 'npm ci 2>&1 | sed "/^npm warn deprecated prebuild-install@7\.1\.3: No longer maintained\./d"'`. This filters the installer deprecation from better-sqlite3 12 because upgrading to 13 would drop Node 20 support.
- `npm run check` must be green (typecheck, bundle, tests — what CI runs). The bundle is built before the README snippet tests execute it.
- Facts are invalidated, not overwritten; raw content and provenance are immutable; erasure
  only happens through governance. A PR that weakens any of that will be declined with thanks.
- A claim in the docs needs a test or a line in docs/policies/ENFORCEMENT.md saying it is not
  enforced. Two 0.3.5 comments asserted properties nothing checked; both were wrong. A change
  to README.md, SECURITY.md, docs/SIGN-IN.md or the consent page brings its assertion in
  `src/docs-accuracy.test.ts`; `src/docs-claims-guard.test.ts` fails the branch otherwise.
- Write against shapes and specs, not other vendors. Comparisons live in the README table only.
- Apache-2.0, and by contributing you license your work the same way.

## Releasing (maintainers)

One command, from an up-to-date, clean `main`, after the changes are written up under
`## X.Y.Z — unreleased` in CHANGELOG.md:

```
npm run release -- patch            # or minor, major, or an exact X.Y.Z
npm run release -- patch --dry-run  # every step printed, nothing changed
```

It refuses — and says why — off `main`, with uncommitted changes, when `main` is behind
`origin`, when the tag exists, when the CHANGELOG has no unreleased section for that version,
or when the name scan finds another project named outside the README table. Then it dates the
CHANGELOG, bumps `package.json` and the lock, runs typecheck, tests and build, commits, tags
`vX.Y.Z` and pushes `main` and the tag. The tag's workflow stages the npm publish; a maintainer
approves it with 2FA (npmjs.com → Staged Packages). Only after npm serves the new version:

```
npm run release:pin   # moves the README install line to the published version, tests, commits, pushes
```

The pin waits because an install line that names a version npm does not have yet fails for
everyone who copies it.

If your Mac serves the [remote connector](README.md#as-a-remote-connector-in-claude-and-chatgpt)
from this checkout under launchd, `release:pin` then rebuilds `dist/`, restarts the job
(`launchctl kickstart -k`) and checks `/health` on `127.0.0.1` and on the job's
`AL_BUDDY_MEMORY_PUBLIC_URL`, printing each result; it exits non-zero if one fails (the pin is
already pushed by then). The job's label is `com.al-buddy.memory-connector` unless
`AL_BUDDY_MEMORY_CONNECTOR_LABEL` names another. With no such job, it skips this step and
prints nothing.

The release also moves `server.json` — the [MCP Registry](https://registry.modelcontextprotocol.io)
entry — to the new version. The registry reads `mcpName` from that version on npm, so
it is listed only after npm serves it. `release:pin` takes care of that: its push starts the
`registry` workflow (`.github/workflows/registry.yml`), which checks npm and publishes with GitHub's
own identity, so no sign-in or token is needed. To run it by hand: `gh workflow run registry`.
