import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const bin = join(import.meta.dirname, "..", "bin", "al-buddy-memory.js");

function init(home: string, path = "", db = "") {
  const env = { ...process.env, HOME: home, PATH: path, VSCODE_APPDATA: home, AL_BUDDY_MEMORY_DB: db || undefined };
  return spawnSync(process.execPath, [bin, "init"], { env, encoding: "utf8", timeout: 30_000 });
}

describe("init", () => {
  it("creates a local memory and preserves Cursor and VS Code settings across reruns", () => {
    const home = mkdtempSync(join(tmpdir(), "memory-init-"));
    try {
      const cursor = join(home, ".cursor");
      mkdirSync(cursor);
      writeFileSync(join(cursor, "mcp.json"), JSON.stringify({ mcpServers: { other: { command: "other" } } }));
      const profile = join(home, "Code", "User");
      mkdirSync(profile, { recursive: true });
      const vscode = join(profile, "mcp.json");
      const other = { type: "stdio", command: "other" };
      writeFileSync(vscode, JSON.stringify({ servers: { other }, inputs: [] }));
      for (let runNumber = 0; runNumber < 2; runNumber++) {
        const run = init(home);
        expect(run.status, run.stderr).toBe(0);
        expect(run.stdout).toMatch(/RESULT: 2\/5 client configurations ready/);
        expect(run.stdout).toContain("grok: CLI not installed");
      }
      const config = JSON.parse(readFileSync(join(cursor, "mcp.json"), "utf8"));
      expect(config.mcpServers.other).toEqual({ command: "other" });
      expect(config.mcpServers["al-buddy-memory"].env.AL_BUDDY_MEMORY_SEMANTIC).toBe("off");
      expect(JSON.parse(readFileSync(vscode, "utf8"))).toEqual({
        inputs: [],
        servers: { other, "al-buddy-memory": { type: "stdio", ...config.mcpServers["al-buddy-memory"] } },
      });
      const custom = JSON.stringify({ servers: { "al-buddy-memory": other } });
      writeFileSync(vscode, custom);
      expect(init(home).stdout).toContain("VS Code: server entry already exists");
      expect(readFileSync(vscode, "utf8")).toBe(custom);
      expect(readFileSync(join(home, ".al-buddy-memory", "brain.db")).length).toBeGreaterThan(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reports a malformed Cursor config without replacing it", () => {
    const home = mkdtempSync(join(tmpdir(), "memory-init-bad-"));
    try {
      const cursor = join(home, ".cursor");
      mkdirSync(cursor);
      writeFileSync(join(cursor, "mcp.json"), "not json");
      const run = init(home);
      expect(run.status).toBe(1);
      expect(run.stdout).toMatch(/RESULT: 0\/3/);
      expect(run.stdout).toContain("Stopped after three consecutive");
      expect(existsSync(join(home, "Code"))).toBe(false);
      expect(readFileSync(join(cursor, "mcp.json"), "utf8")).toBe("not json");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("registers the same keyword-only server with installed Claude Code and Codex CLIs", () => {
    const home = mkdtempSync(join(tmpdir(), "memory-init-clis-"));
    try {
      const mockBin = join(home, "mock-bin");
      mkdirSync(mockBin);
      for (const client of ["claude", "codex"]) {
        const file = join(mockBin, client);
        writeFileSync(file, `#!/bin/sh\nif [ "$2" = get ]; then exit 1; fi\nprintf '%s\\n' "$@" > "$HOME/${client}-args"\n`);
        chmodSync(file, 0o755);
      }
      const run = init(home, mockBin);
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toMatch(/RESULT: 4\/5 client configurations ready/);
      for (const client of ["claude", "codex"]) {
        const args = readFileSync(join(home, `${client}-args`), "utf8");
        expect(args).toContain("AL_BUDDY_MEMORY_SEMANTIC=off");
        expect(args).toMatch(/npx\n-y\nal-buddy-memory\nmcp/);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("uses Grok's MCP commands once and starts the registered server with the selected database", () => {
    const home = mkdtempSync(join(tmpdir(), "memory-init-grok-"));
    try {
      const grok = join(home, "grok");
      const db = join(home, "custom memory.db");
      const argsFile = join(home, "grok-args");
      writeFileSync(grok, `#!/bin/sh
if [ "$1" != mcp ]; then exit 1; fi
if [ "$2" = list ] && [ "$3" = --json ]; then
  if [ -f "$HOME/grok-args" ]; then
    echo '[{"name":"al-buddy-memory"}]'
  else
    echo '[{"name":"other"}]'
  fi
elif [ "$2" = add ]; then
  printf '%s\\n' "$@" >> "$HOME/grok-args"
else
  exit 1
fi
`, { mode: 0o755 });
      const first = init(home, home, db);
      expect(first.status, first.stderr).toBe(0);
      expect(first.stdout).toContain("RESULT: 3/5 client configurations ready");
      expect(init(home, home, db).stdout).toContain("grok: server entry already exists");
      const args = readFileSync(argsFile, "utf8").trimEnd().split("\n");
      expect(args).toEqual(["mcp", "add", "al-buddy-memory", "--", "npx", "-y", "al-buddy-memory", "mcp", "--keyword-only", "--db", db]);
      const vscode = JSON.parse(readFileSync(join(home, "Code", "User", "mcp.json"), "utf8"));
      expect(vscode.servers["al-buddy-memory"].env.AL_BUDDY_MEMORY_DB).toBe(db);
      const server = spawnSync(process.execPath, [bin, ...args.slice(7)], {
        env: { HOME: home }, encoding: "utf8", timeout: 30_000, input: "",
      });
      expect(server.status, server.stderr).toBe(0);
      expect(server.stderr).toContain("recall is keyword-only");
      expect(existsSync(join(home, ".al-buddy-memory", "brain.db"))).toBe(false);
      expect(existsSync(db)).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each([
    ["malformed JSON", 'echo "bad json"', "cannot parse server list"],
    ["unexpected shape", 'echo \'{"servers":[{}]}\'', "unrecognized server list"],
    ["failed lookup", 'echo "config unavailable" >&2\nexit 1', "cannot list servers: config unavailable"],
  ])("preserves existing settings on a Grok lookup with %s and a bad VS Code file", (_, lookup, message) => {
    const home = mkdtempSync(join(tmpdir(), "memory-init-errors-"));
    try {
      const profile = join(home, "Code", "User");
      mkdirSync(profile, { recursive: true });
      const vscode = join(profile, "mcp.json");
      writeFileSync(vscode, '{"servers":[]}');
      writeFileSync(join(home, "grok"), `#!/bin/sh
if [ "$2" = add ]; then echo added > "$HOME/added"; fi
${lookup}
`, { mode: 0o755 });
      const run = init(home, home);
      expect(run.status).toBe(1);
      expect(run.stdout).toContain("VS Code: servers in");
      expect(run.stdout).toContain(`grok: ${message}`);
      expect(run.stdout).toContain("RESULT: 1/5 client configurations ready");
      expect(readFileSync(vscode, "utf8")).toBe('{"servers":[]}');
      expect(existsSync(join(home, "added"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("leaves a competing VS Code write alone and reports a failed Grok add", () => {
    const home = mkdtempSync(join(tmpdir(), "memory-init-locked-"));
    try {
      const profile = join(home, "Code", "User");
      mkdirSync(profile, { recursive: true });
      const temp = join(profile, "mcp.json.init.tmp");
      writeFileSync(temp, "another init");
      writeFileSync(join(home, "grok"), `#!/bin/sh
if [ "$2" = list ]; then echo '{"servers":{}}'; exit 0; fi
echo "read-only config" >&2
exit 1
`, { mode: 0o755 });
      const run = init(home, home);
      expect(run.status).toBe(1);
      expect(run.stdout).toContain("VS Code: EEXIST");
      expect(run.stdout).toContain("grok: cannot add server: read-only config");
      expect(run.stdout).toContain("RESULT: 1/5 client configurations ready");
      expect(readFileSync(temp, "utf8")).toBe("another init");
      expect(existsSync(join(profile, "mcp.json"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("refuses a missing MCP database path before starting a server", () => {
    const run = spawnSync(process.execPath, [bin, "mcp", "--db", "--keyword-only"], { encoding: "utf8", timeout: 30_000 });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("mcp: --db requires a path");
  });
});
