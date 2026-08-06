#!/usr/bin/env node
/**
 * Minimal Agent Plugins v1 test client.
 *
 * Acts like a spec-conformant client (agent-plugins-spec v1.0.0):
 *   1. Validates plugin.json (required fields, name constraints, closed schema).
 *   2. Discovers skills/ and mcp.json from their fixed locations.
 *   3. For each stdio server: expands ${PLUGIN_ROOT}/${PLUGIN_DATA} in args/env/cwd,
 *      provides PLUGIN_ROOT and PLUGIN_DATA in the subprocess environment,
 *      launches the server, and runs the MCP handshake + tools/list.
 *   4. Optionally runs a live tool call: --call <tool> '<json-args>'.
 *
 * Usage:
 *   node scripts/test-plugin.mjs <plugin-root> [--call <tool> '<json-args>']
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, isAbsolute } from "node:path";

const [pluginRootArg, ...rest] = process.argv.slice(2);
if (!pluginRootArg) {
  console.error("Usage: node scripts/test-plugin.mjs <plugin-root> [--call <tool> '<json-args>']");
  process.exit(2);
}
const pluginRoot = resolve(pluginRootArg);
let call = null;
const callIdx = rest.indexOf("--call");
if (callIdx !== -1) {
  call = { name: rest[callIdx + 1], args: JSON.parse(rest[callIdx + 2] ?? "{}") };
}

let failures = 0;
const ok = (msg) => console.log(`  PASS  ${msg}`);
const fail = (msg) => {
  failures++;
  console.error(`  FAIL  ${msg}`);
};

// 1. Manifest
console.log("== plugin.json ==");
const PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
const MCP_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json";
const ALLOWED_MANIFEST_FIELDS = new Set([
  "$schema", "name", "version", "description", "author",
  "homepage", "repository", "license", "keywords", "extensions",
]);
const NAME_RE = /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;

const manifest = JSON.parse(readFileSync(join(pluginRoot, "plugin.json"), "utf8"));
manifest.$schema === PLUGIN_SCHEMA
  ? ok("$schema is the canonical 1.0.0 identifier")
  : fail(`unexpected $schema: ${manifest.$schema}`);
typeof manifest.name === "string" && manifest.name.length >= 1 && manifest.name.length <= 64 && NAME_RE.test(manifest.name)
  ? ok(`name "${manifest.name}" satisfies naming constraints`)
  : fail(`invalid name: ${JSON.stringify(manifest.name)}`);
const unknown = Object.keys(manifest).filter((k) => !ALLOWED_MANIFEST_FIELDS.has(k));
unknown.length === 0
  ? ok("no unknown top-level fields (closed schema)")
  : fail(`unknown top-level fields: ${unknown.join(", ")}`);

// 2. Component discovery (fixed locations)
console.log("== component discovery ==");
const skillsDir = join(pluginRoot, "skills");
if (existsSync(skillsDir) && statSync(skillsDir).isDirectory()) {
  const skills = readdirSync(skillsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(skillsDir, e.name, "SKILL.md")))
    .map((e) => e.name);
  skills.length > 0
    ? ok(`discovered skill(s): ${skills.join(", ")}`)
    : fail("skills/ exists but contains no skill directories with SKILL.md");
  for (const s of skills) {
    const text = readFileSync(join(skillsDir, s, "SKILL.md"), "utf8");
    /^---\n[\s\S]*?\bname:\s*\S+[\s\S]*?\bdescription:\s*\S+[\s\S]*?\n---/.test(text)
      ? ok(`skill "${s}" has name + description frontmatter`)
      : fail(`skill "${s}" is missing required frontmatter`);
  }
} else {
  console.log("  INFO  no skills/ directory (allowed)");
}

const mcpPath = join(pluginRoot, "mcp.json");
const mcp = JSON.parse(readFileSync(mcpPath, "utf8"));
mcp.$schema === MCP_SCHEMA
  ? ok("mcp.json $schema is the canonical 1.0.0 identifier")
  : fail(`unexpected mcp.json $schema: ${mcp.$schema}`);
const extraTop = Object.keys(mcp).filter((k) => k !== "$schema" && k !== "mcpServers");
extraTop.length === 0
  ? ok("mcp.json has only $schema and mcpServers")
  : fail(`mcp.json has extra top-level fields: ${extraTop.join(", ")}`);

// 3. Launch each stdio server like a conformant client
const pluginData = mkdtempSync(join(tmpdir(), "plugin-data-"));
const expand = (s) => s.replaceAll("${PLUGIN_ROOT}", pluginRoot).replaceAll("${PLUGIN_DATA}", pluginData);

function rpc(child, msg) {
  child.stdin.write(JSON.stringify(msg) + "\n");
}

async function testServer(name, cfg) {
  console.log(`== server "${name}" ==`);
  if (cfg.type !== "stdio") {
    console.log(`  INFO  skipping non-stdio server (type=${cfg.type})`);
    return;
  }
  const allowed = new Set(["type", "command", "args", "env", "cwd"]);
  const extra = Object.keys(cfg).filter((k) => !allowed.has(k));
  extra.length === 0
    ? ok("stdio variant has no unknown fields")
    : fail(`unknown fields in server config: ${extra.join(", ")}`);
  (cfg.env && ("PLUGIN_ROOT" in cfg.env || "PLUGIN_DATA" in cfg.env)) &&
    fail("env must not contain reserved PLUGIN_ROOT/PLUGIN_DATA");

  const command = cfg.command.startsWith("./") ? resolve(pluginRoot, cfg.command) : cfg.command;
  if (cfg.command.startsWith("./") || isAbsolute(cfg.command)) {
    if (!resolve(command).startsWith(pluginRoot)) fail("command escapes plugin root");
  }
  const args = (cfg.args ?? []).map(expand);
  const env = {
    ...process.env,
    ...Object.fromEntries(Object.entries(cfg.env ?? {}).map(([k, v]) => [k, expand(v)])),
    PLUGIN_ROOT: pluginRoot,
    PLUGIN_DATA: pluginData,
  };
  const cwd = cfg.cwd ? expand(cfg.cwd) : pluginRoot;

  const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "inherit"] });
  const responses = new Map();
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && responses.has(msg.id)) responses.get(msg.id)(msg);
    }
  });
  const request = (id, method, params) =>
    new Promise((resolveP, rejectP) => {
      const t = setTimeout(() => rejectP(new Error(`timeout waiting for ${method}`)), 30000);
      responses.set(id, (msg) => {
        clearTimeout(t);
        resolveP(msg);
      });
      rpc(child, { jsonrpc: "2.0", id, method, params });
    });

  try {
    const init = await request(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "agent-plugins-test-client", version: "1.0.0" },
    });
    init.result?.serverInfo
      ? ok(`handshake ok: ${init.result.serverInfo.name} v${init.result.serverInfo.version}`)
      : fail("initialize returned no serverInfo");
    rpc(child, { jsonrpc: "2.0", method: "notifications/initialized" });

    const tools = await request(2, "tools/list", {});
    const names = (tools.result?.tools ?? []).map((t) => t.name);
    names.length > 0 ? ok(`tools/list returned ${names.length} tools: ${names.join(", ")}`) : fail("no tools listed");

    if (call) {
      const result = await request(3, "tools/call", { name: call.name, arguments: call.args });
      const text = result.result?.content?.[0]?.text ?? JSON.stringify(result);
      if (result.result?.isError) {
        fail(`tools/call ${call.name} returned an error:\n${text}`);
      } else {
        ok(`tools/call ${call.name} succeeded`);
        console.log(text);
      }
    }
  } catch (err) {
    fail(String(err));
  } finally {
    child.kill();
  }
}

for (const [name, cfg] of Object.entries(mcp.mcpServers ?? {})) {
  await testServer(name, cfg);
}

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
