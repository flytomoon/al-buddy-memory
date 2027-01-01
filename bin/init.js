import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { SqliteMemoryStore } from "../dist/index.js";

const name = "al-buddy-memory";
const serverEnv = () => ({ AL_BUDDY_MEMORY_SEMANTIC: "off", ...(process.env.AL_BUDDY_MEMORY_DB ? { AL_BUDDY_MEMORY_DB: process.env.AL_BUDDY_MEMORY_DB } : {}) });
const server = () => ({ command: "npx", args: ["-y", "al-buddy-memory", "mcp"], env: serverEnv() });

function command(binary, args) {
  return spawnSync(binary, args, { encoding: "utf8", timeout: 15_000, stdio: "pipe" });
}

function configureCli(binary, addArgs) {
  const found = command(binary, ["mcp", "get", name]);
  if (found.error?.code === "ENOENT") return `${binary}: CLI not installed; configure it after installing ${binary}`;
  if (found.error) throw new Error(`${binary}: ${found.error.message}`);
  if (found.status === 0) return `${binary}: server entry already exists`;
  const added = command(binary, addArgs);
  if (added.error || added.status !== 0) {
    throw new Error(`${binary}: ${added.error?.message ?? added.stderr?.trim() ?? `exit ${added.status}`}`);
  }
  return `${binary}: server entry added`;
}

function configureGrok() {
  // Grok owns its TOML file. Check its effective list before adding a user entry.
  const list = command("grok", ["mcp", "list", "--json"]);
  if (list.error?.code === "ENOENT") return "grok: CLI not installed; rerun init after installing grok";
  if (list.error || list.status !== 0) {
    throw new Error(`grok: cannot list servers: ${list.error?.message ?? (list.stderr.trim() || `exit ${list.status}`)}`);
  }
  let servers;
  try {
    const result = JSON.parse(list.stdout);
    servers = Object.hasOwn(result, "servers") ? result.servers : result;
  } catch (err) {
    throw new Error(`grok: cannot parse server list: ${err.message}`);
  }
  const valid = Array.isArray(servers)
    ? servers.every(entry => typeof entry === "string" || typeof entry?.name === "string")
    : servers && typeof servers === "object" && Object.values(servers).every(entry => entry && typeof entry === "object");
  if (!valid) throw new Error("grok: unrecognized server list; check grok mcp list --json before adding a server");
  const exists = Array.isArray(servers)
    ? servers.some(entry => entry === name || entry?.name === name)
    : Object.hasOwn(servers, name);
  if (exists) return "grok: server entry already exists";
  const { command: executable, args, env } = server();
  const db = env.AL_BUDDY_MEMORY_DB ? ["--db", env.AL_BUDDY_MEMORY_DB] : [];
  const added = command("grok", ["mcp", "add", name, "--", executable, ...args, "--keyword-only", ...db]);
  if (added.error || added.status !== 0) {
    throw new Error(`grok: cannot add server: ${added.error?.message ?? (added.stderr.trim() || `exit ${added.status}`)}`);
  }
  return "grok: server entry added";
}

function vscodeProfile(home) {
  const root = process.env.VSCODE_APPDATA || {
    darwin: join(home, "Library", "Application Support"),
    win32: process.env.APPDATA || join(home, "AppData", "Roaming"),
  }[process.platform] || process.env.XDG_CONFIG_HOME || join(home, ".config");
  return join(root, "Code", "User", "mcp.json");
}

function configureJson(client, file, key, entry) {
  // Reserve the file before reading so concurrent init runs cannot lose entries.
  const temp = `${file}.init.tmp`;
  let fd;
  let renamed = false;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    fd = openSync(temp, "wx", 0o600);
    let config = {};
    try {
      config = JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
      if (err.code !== "ENOENT") throw new Error(`cannot read ${file}: ${err.message}`);
    }
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error(`${file} must be a JSON object`);
    const entries = config[key] === undefined ? {} : config[key];
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
      throw new Error(`${key} in ${file} must be a JSON object`);
    }
    if (Object.hasOwn(entries, name)) return `${client}: server entry already exists`;
    config[key] = { ...entries, [name]: entry };
    writeFileSync(fd, JSON.stringify(config, null, 2) + "\n");
    renameSync(temp, file);
    renamed = true;
    return `${client}: server entry added to ${file}`;
  } catch (err) {
    throw new Error(`${client}: ${err.message}`);
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
      if (!renamed) unlinkSync(temp);
    }
  }
}

export function init() {
  const home = homedir();
  const db = process.env.AL_BUDDY_MEMORY_DB ?? join(home, ".al-buddy-memory", "brain.db");
  const store = new SqliteMemoryStore(db);
  store.close();
  const lines = [`Memory: ${db}`];
  let attempted = 0;
  let succeeded = 0;
  let failed = 0;
  let consecutiveFailures = 0;
  const tasks = [
    () => configureCli("claude", ["mcp", "add", "--scope", "user", name, "-e", ...Object.entries(serverEnv()).map(([key, value]) => `${key}=${value}`), "--", "npx", "-y", "al-buddy-memory", "mcp"]),
    () => configureJson("Cursor", join(home, ".cursor", "mcp.json"), "mcpServers", server()),
    () => configureCli("codex", ["mcp", "add", name, ...Object.entries(serverEnv()).flatMap(([key, value]) => ["--env", `${key}=${value}`]), "--", "npx", "-y", "al-buddy-memory", "mcp"]),
    () => configureJson("VS Code", vscodeProfile(home), "servers", { type: "stdio", ...server() }),
    configureGrok,
  ];
  for (const task of tasks) {
    attempted++;
    try {
      const line = task();
      lines.push(line);
      if (line.includes("not installed")) {
        consecutiveFailures++;
      } else {
        succeeded++;
        consecutiveFailures = 0;
      }
    } catch (err) {
      failed++;
      consecutiveFailures++;
      lines.push(err.message);
    }
    if (consecutiveFailures >= 3) {
      lines.push("Stopped after three consecutive client configuration failures");
      break;
    }
  }
  lines.push("Restart each configured client, then ask it to remember a fact.");
  return { lines, attempted, succeeded, failed };
}
