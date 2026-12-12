import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import path from "node:path";
import test from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { currentAuditAttribution } from "../dist/audit.js";
import { loadConfig } from "../dist/config.js";
import { loadHttpSettings, startHttpServer } from "../dist/http.js";
import { isAllowedOrigin } from "../dist/http-security.js";
import { createMcpServer } from "../dist/mcp.js";
import { SourceClient } from "../dist/sources.js";
import { daemonFixture, startGatewayProxy } from "./fixtures/gateway.mjs";

const token = "temporary-test-key";
const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: {
  protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "gateway-test", version: "1" },
} };

function headers(key = token, sessionId) {
  return { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream",
    ...(sessionId ? { "mcp-session-id": sessionId, "mcp-protocol-version": "2025-03-26" } : {}) };
}

async function rpc(url, message, key = token, sessionId, extraHeaders = {}) {
  const response = await fetch(url, { method: "POST", headers: { ...headers(key, sessionId), ...extraHeaders }, body: JSON.stringify(message) });
  const text = await response.text();
  const payload = text.startsWith("event:") || text.startsWith("data:")
    ? text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6))).find((message) => message.id !== undefined)
    : text ? JSON.parse(text) : undefined;
  return { response, payload, sessionId: response.headers.get("mcp-session-id") };
}

async function initializeSession(url, key = token, extraHeaders = {}) {
  const result = await rpc(url, initialize, key, undefined, extraHeaders);
  assert.equal(result.response.status, 200);
  assert.equal(result.payload.result.serverInfo.name, "vantamcpd");
  assert.ok(result.sessionId);
  const notified = await rpc(url, { jsonrpc: "2.0", method: "notifications/initialized" }, key, result.sessionId, extraHeaders);
  assert.equal(notified.response.status, 202);
  return result;
}

async function listener(context, options = {}) {
  const http = await startHttpServer({ host: "127.0.0.1", port: 0, tokenDigest: createHash("sha256").update(token).digest() },
    options.factory ?? (() => new McpServer({ name: "vantamcpd", version: "test" })), options.trustedOrigins, options.idleTimeoutMs);
  context.after(() => http.close());
  return http;
}

function rawStatus(url, options, body) {
  return new Promise((resolve, reject) => {
    const req = request(url, options, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode));
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("HTTP startup rejects unsafe binds and missing, empty or exposed token files", async (context) => {
  const fixture = await daemonFixture(context, { monitoring: { web: false } });
  for (const bind of ["0.0.0.0:18092", "192.0.2.1:18092", "[::]:18092", "localhost:0", "127.0.0.1:65536", "localhost:abc", ""]) {
    const result = spawnSync(process.execPath, ["dist/index.js"], { env: { ...fixture.env, VANTA_HTTP: bind }, encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /VANTA_HTTP must be a loopback/);
    assert.equal(result.stdout, "");
  }
  for (const file of ["", path.join(fixture.directory, "missing")]) {
    assert.throws(() => loadHttpSettings({ ...fixture.env, VANTA_HTTP_TOKEN_FILE: file }), /VANTA_HTTP_TOKEN_FILE/);
  }
  for (const mode of [0o640, 0o604, 0o644, 0o660]) {
    chmodSync(fixture.tokenFile, mode);
    assert.throws(() => loadHttpSettings(fixture.env), /0600 or stricter/);
  }
  chmodSync(fixture.tokenFile, 0o600);
  writeFileSync(fixture.tokenFile, " \n\t");
  assert.throws(() => loadHttpSettings(fixture.env), /must not be empty/);
  writeFileSync(fixture.tokenFile, "  test-key\n");
  chmodSync(fixture.tokenFile, 0o400);
  for (const bind of ["127.0.0.1:18092", "localhost:18092", "[::1]:18092", "::1:18092"]) {
    const settings = loadHttpSettings({ ...fixture.env, VANTA_HTTP: bind });
    assert.deepEqual(settings.tokenDigest, createHash("sha256").update("test-key").digest());
    assert.equal(settings.port, 18092);
  }
  assert.equal(loadHttpSettings({}), undefined);
});

test("HTTP challenges every missing or incorrect bearer credential without logging it", async (context) => {
  const http = await listener(context);
  for (const authorization of [undefined, "Bearer wrong", `Basic ${token}`, "Bearer", `Bearer ${token} extra`]) {
    const requestHeaders = headers();
    if (authorization === undefined) delete requestHeaders.authorization;
    else requestHeaders.authorization = authorization;
    const response = await fetch(http.url, { method: "POST", headers: requestHeaders, body: JSON.stringify(initialize) });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("www-authenticate"), 'Bearer realm="vanta"');
    assert.doesNotMatch(await response.text(), new RegExp(token));
  }
});

test("HTTP rejects rebinding and foreign origins, accepts exact trusted origins", async (context) => {
  const origin = "http://gateway.tailnet.ts.net:8000";
  const http = await listener(context, { trustedOrigins: [origin] });
  for (const host of ["evil.example", "localhost", "127.0.0.1:1", `localhost.evil.example:${http.server.address().port}`]) {
    assert.equal(await rawStatus(http.url, { method: "POST", headers: { ...headers(), host } }, JSON.stringify(initialize)), 403);
  }
  for (const value of ["https://evil.example", "null", `${origin}/`, `${origin}.evil.example`]) {
    assert.equal((await rpc(http.url, initialize, token, undefined, { origin: value })).response.status, 403);
  }
  await initializeSession(http.url, token, { origin });
  await initializeSession(http.url, token, { origin: "http://[::1]:18092", host: `[::1]:${http.server.address().port}` });
  for (const value of ["", "http://localhost/", "http://user:pass@localhost", "file:///tmp", "http://127.0.0.1.evil.example"]) {
    assert.equal(isAllowedOrigin(value), false);
  }
});

test("HTTP enforces routing, JSON and both fixed-length and chunked body limits", async (context) => {
  const http = await listener(context);
  assert.equal((await fetch(`${http.url}/other`, { headers: headers() })).status, 404);
  for (const method of ["PUT", "PATCH", "OPTIONS"]) {
    const response = await fetch(http.url, { method, headers: headers() });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "POST, GET, DELETE");
  }
  assert.equal((await fetch(http.url, { method: "POST", headers: headers(), body: "{" })).status, 400);
  assert.equal((await rpc(http.url, { jsonrpc: "2.0", id: 1, method: "tools/list" })).response.status, 400);
  assert.equal((await fetch(http.url, { method: "POST", headers: headers(), body: "x".repeat(4 * 1024 * 1024 + 1) })).status, 413);
  const chunked = await new Promise((resolve, reject) => {
    const req = request(http.url, { method: "POST", headers: { ...headers(), "transfer-encoding": "chunked" } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.write(Buffer.alloc(4 * 1024 * 1024, 32));
    req.end("x");
  });
  assert.equal(chunked, 413);
});

test("HTTP reserves at most 16 sessions under concurrent initialization and recovers deleted slots", async (context) => {
  const http = await listener(context);
  const initialized = await Promise.all(Array.from({ length: 20 }, () => rpc(http.url, initialize)));
  const accepted = initialized.filter(({ response }) => response.status === 200);
  const rejected = initialized.filter(({ response }) => response.status === 503);
  assert.equal(accepted.length, 16);
  assert.equal(rejected.length, 4);
  for (const result of rejected) assert.equal(result.payload.error.code, -32000);
  const deleted = await fetch(http.url, { method: "DELETE", headers: headers(token, accepted[0].sessionId) });
  assert.equal(deleted.status, 200);
  await initializeSession(http.url);
});

test("idle expiry closes SSE streams and removes the session", async (context) => {
  const http = await listener(context, { idleTimeoutMs: 40 });
  const { sessionId } = await initializeSession(http.url);
  const stream = await fetch(http.url, { headers: { ...headers(token, sessionId), accept: "text/event-stream" }, signal: AbortSignal.timeout(3000) });
  assert.equal(stream.status, 200);
  await stream.text();
  assert.equal((await rpc(http.url, { jsonrpc: "2.0", id: 2, method: "ping" }, token, sessionId)).response.status, 404);
});

test("two real tool servers share context while concurrent audit attribution remains separate", async (context) => {
  const fixture = await daemonFixture(context, { monitoring: { web: false } });
  const config = loadConfig(fixture.configFile);
  let arrived = 0;
  let release;
  const barrier = new Promise((resolve) => { release = resolve; });
  const attributions = [];
  const pool = { async execMany(nodes, command) {
    arrived += 1;
    if (arrived === 2) release();
    await barrier;
    attributions.push({ ...currentAuditAttribution(), command });
    return nodes.map((node) => ({ node: node.name, host: node.host, ok: true, code: 0, stdout: "test|ok", stderr: "", durationMs: 1 }));
  } };
  const ctx = { config, pool, jobs: {}, modules: { catalog: { modules: [] } }, sources: new SourceClient(config) };
  const http = await listener(context, { factory: () => createMcpServer(ctx) });
  const sessions = await Promise.all([initializeSession(http.url), initializeSession(http.url)]);
  const lists = await Promise.all(sessions.map(({ sessionId }) => rpc(http.url, { jsonrpc: "2.0", id: 2, method: "tools/list" }, token, sessionId)));
  for (const list of lists) assert.ok(list.payload.result.tools.some((tool) => tool.name === "cluster_list_nodes"));
  const calls = await Promise.all(sessions.map(({ sessionId }, index) => rpc(http.url, { jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: index ? "cluster_status" : "cluster_run", arguments: index ? { targets: ["test-worker"] } : { command: "printf marker", targets: ["test-worker"] } },
  }, token, sessionId)));
  for (const call of calls) assert.notEqual(call.payload.result.isError, true);
  assert.deepEqual(attributions.map((item) => item.tool).sort(), ["cluster_run", "cluster_status"]);
  assert.match(attributions.find((item) => item.tool === "cluster_run").parameters, /printf marker/);
  assert.doesNotMatch(attributions.find((item) => item.tool === "cluster_status").parameters, /printf marker/);
});

test("one daemon loads HTTP from .env, serves two clients and releases both listeners on SIGTERM", async (context) => {
  const publicUrl = "http://gateway.tailnet.ts.net:8000/vanta/";
  const fixture = await daemonFixture(context, { envFile: true, monitoring: { publicUrl } });
  await fixture.start();
  const sessions = await Promise.all([initializeSession(fixture.url, fixture.token), initializeSession(fixture.url, fixture.token)]);
  for (const session of sessions) {
    assert.match(session.payload.result.instructions, new RegExp(publicUrl));
    const listed = await rpc(fixture.url, { jsonrpc: "2.0", id: 2, method: "tools/list" }, fixture.token, session.sessionId);
    assert.ok(listed.payload.result.tools.some((tool) => tool.name === "cluster_list_nodes"));
    const nodes = await rpc(fixture.url, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "cluster_list_nodes", arguments: {} } }, fixture.token, session.sessionId);
    const monitoring = JSON.parse(nodes.payload.result.content[0].text).monitoring;
    assert.equal(monitoring.dashboard, publicUrl);
    assert.equal(monitoring.localDashboard, `http://127.0.0.1:${fixture.webPort}`);
    const monitor = await rpc(fixture.url, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "cluster_monitor", arguments: {} } }, fixture.token, session.sessionId);
    assert.equal(monitor.payload.result.structuredContent.url, publicUrl);
    assert.equal(monitor.payload.result.structuredContent.localDashboard, `http://127.0.0.1:${fixture.webPort}`);
  }
  assert.equal(fixture.stderr.match(/monitor dashboard:/g).length, 1);
  assert.equal(fixture.stdout, "");
  assert.doesNotMatch(fixture.stderr, new RegExp(fixture.token));
  const streams = await Promise.all([
    fetch(fixture.url, { headers: { ...headers(fixture.token, sessions[0].sessionId), accept: "text/event-stream" } }),
    fetch(`http://127.0.0.1:${fixture.webPort}/api/stream`),
  ]);
  const ended = streams.map((response) => response.text().catch(() => "closed"));
  await fixture.stop();
  await Promise.all(ended);
  for (const port of [fixture.mcpPort, fixture.webPort]) await assert.rejects(fetch(`http://127.0.0.1:${port}/`));
});

test("a failed dashboard bind never advertises publicUrl in instructions or tools", async (context) => {
  const occupied = await startGatewayProxy({ token, webPort: 1, mcpPort: 1 });
  context.after(() => occupied.close());
  const fixture = await daemonFixture(context, { webPort: occupied.server.address().port, monitoring: { publicUrl: "https://gateway.example/vanta/" } });
  await fixture.start();
  const initialized = await initializeSession(fixture.url, fixture.token);
  assert.doesNotMatch(initialized.payload.result.instructions, /gateway.example/);
  const nodes = await rpc(fixture.url, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "cluster_list_nodes", arguments: {} } }, fixture.token, initialized.sessionId);
  const monitoring = JSON.parse(nodes.payload.result.content[0].text).monitoring;
  assert.equal(monitoring.running, false);
  assert.equal(monitoring.dashboard, undefined);
  assert.equal(monitoring.localDashboard, undefined);
  const monitor = await rpc(fixture.url, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "cluster_monitor", arguments: {} } }, fixture.token, initialized.sessionId);
  assert.equal(monitor.payload.result.isError, true);
  assert.doesNotMatch(monitor.payload.result.content[0].text, /gateway.example/);
});

test("stdio remains the default and returns the original readiness message", async (context) => {
  const fixture = await daemonFixture(context, { stdio: true, monitoring: { web: false } });
  await fixture.start();
  assert.match(fixture.stderr, /vantamcpd ready: 1 node\(s\) from/);
  fixture.child.stdin.write(`${JSON.stringify(initialize)}\n`);
  let response = "";
  for await (const chunk of fixture.child.stdout) {
    response += chunk;
    if (response.includes("\n")) break;
  }
  assert.equal(JSON.parse(response.trim()).result.serverInfo.name, "vantamcpd");
});

test("Traefik-style proxy rewrites Host, strips /vanta and carries assets, APIs, SSE and MCP", async (context) => {
  const origin = "http://gateway.tailnet.ts.net:8000";
  const fixture = await daemonFixture(context, { monitoring: { trustedOrigins: [origin] } });
  await fixture.start();
  const proxy = await startGatewayProxy({ mcpPort: fixture.mcpPort, webPort: fixture.webPort, token: fixture.token });
  context.after(() => proxy.close());
  const proxyHeaders = { authorization: `Bearer ${fixture.token}`, origin, host: "gateway.tailnet.ts.net:8000" };
  assert.equal((await fetch(`${proxy.url}/vanta/`)).status, 401);
  for (const resource of ["", "style.css", "app.js", "icon.svg", "time.js", "api/summary", "api/jobs", "api/events", "api/node?name=test-worker"]) {
    const response = await fetch(`${proxy.url}/vanta/${resource}`, { headers: proxyHeaders });
    assert.equal(response.status, 200, resource);
    if (resource === "") assert.equal(response.headers.get("content-security-policy").includes("base-uri 'none'"), true);
    await response.arrayBuffer();
  }
  const foreign = await fetch(`${proxy.url}/vanta/api/summary`, { headers: { ...proxyHeaders, origin: "http://foreign.example" } });
  assert.equal(foreign.status, 403);
  assert.equal(await rawStatus(`http://127.0.0.1:${fixture.webPort}/api/summary`, { headers: { host: "foreign.example" } }), 403);
  const stream = await fetch(`${proxy.url}/vanta/api/stream`, { headers: proxyHeaders, signal: AbortSignal.timeout(5000) });
  const reader = stream.body.getReader();
  const initial = await reader.read();
  assert.match(Buffer.from(initial.value).toString(), /retry: 2000/);
  const initialized = await initializeSession(`${proxy.url}/mcp`, fixture.token, { origin, host: "gateway.tailnet.ts.net:8000" });
  await rpc(`${proxy.url}/mcp`, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "cluster_run", arguments: { command: "printf harmless", targets: ["test-worker"] } } }, fixture.token, initialized.sessionId, { origin });
  let event = "";
  while (!event.includes("data:")) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    event += Buffer.from(chunk.value).toString();
  }
  assert.match(event, /cluster_run/);
  await reader.cancel();
  const noOrigin = await fetch(`${proxy.url}/vanta/api/summary`, { headers: { authorization: `Bearer ${fixture.token}` } });
  assert.equal(noOrigin.status, 200);
  await noOrigin.arrayBuffer();
  assert.ok(proxy.requests.some((req) => req.origin === null));
});

test("dashboard source keeps every request prefix-relative", () => {
  for (const file of ["index.html", "app.js", "style.css", "time.js"]) {
    assert.doesNotMatch(readFileSync(new URL(`../src/web/${file}`, import.meta.url), "utf8"), /(?:href|src)=["']\/|(?:fetch|EventSource)\(["']\//);
  }
});

test("HTTP authenticates and creates an SDK session before serving tools", async (context) => {
  let factories = 0;
  const http = await startHttpServer({ host: "127.0.0.1", port: 0, tokenDigest: createHash("sha256").update(token).digest() }, () => {
    factories += 1;
    const server = new McpServer({ name: "vantamcpd", version: "test" });
    server.registerTool("cluster_list_nodes", { inputSchema: {} }, async () => ({ content: [{ type: "text", text: "test" }] }));
    return server;
  });
  context.after(() => http.close());
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
  const denied = await fetch(http.url, { method: "POST", headers: { ...headers, authorization: "Bearer wrong" }, body: JSON.stringify(initialize) });
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get("www-authenticate"), 'Bearer realm="vanta"');
  const response = await fetch(http.url, { method: "POST", headers, body: JSON.stringify(initialize) });
  assert.equal(response.status, 200);
  const sessionId = response.headers.get("mcp-session-id");
  assert.ok(sessionId);
  assert.match(await response.text(), /"name":"vantamcpd"/);
  const initialized = await fetch(http.url, { method: "POST", headers: { ...headers, "mcp-session-id": sessionId }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  assert.equal(initialized.status, 202);
  const listed = await fetch(http.url, { method: "POST", headers: { ...headers, "mcp-session-id": sessionId }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) });
  assert.equal(listed.status, 200);
  assert.match(await listed.text(), /cluster_list_nodes/);
  assert.equal(factories, 1);
  const deleted = await fetch(http.url, { method: "DELETE", headers: { ...headers, "mcp-session-id": sessionId } });
  assert.equal(deleted.status, 200);
  const expired = await fetch(http.url, { method: "GET", headers: { ...headers, "mcp-session-id": sessionId } });
  assert.equal(expired.status, 404);
});