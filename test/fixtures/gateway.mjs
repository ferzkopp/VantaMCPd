import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");

export async function unusedPort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export async function startGatewayProxy({ mcpPort, webPort, token, port = 0 }) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ path: req.url, origin: req.headers.origin ?? null });
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end(); return; }
    const dashboard = req.url.startsWith("/vanta/");
    const upstreamPort = dashboard ? webPort : req.url.split("?")[0] === "/mcp" ? mcpPort : undefined;
    if (!upstreamPort) { res.writeHead(404).end(); return; }
    const upstream = request({ host: "127.0.0.1", port: upstreamPort,
      path: dashboard ? req.url.slice("/vanta".length) : req.url, method: req.method,
      headers: { ...req.headers, host: `127.0.0.1:${upstreamPort}` },
    }, (response) => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.on("aborted", () => upstream.destroy());
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return { server, requests, url: `http://127.0.0.1:${server.address().port}`, close: () => {
    const stopped = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    return stopped;
  } };
}

export async function daemonFixture(context, options = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), "vanta-gateway-"));
  mkdirSync(path.join(directory, "home"));
  const mcpPort = options.mcpPort ?? await unusedPort();
  const webPort = options.webPort ?? await unusedPort();
  const token = "temporary-fixture-token";
  const tokenFile = path.join(directory, "http-token");
  const configFile = path.join(directory, "inventory.json");
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  writeFileSync(configFile, JSON.stringify({
    defaults: { user: "test", privateKeyPath: path.join(directory, "unused-key"), autoDiscoverHardware: false,
      autoUpdateModules: false, connectTimeoutMs: 100, commandTimeoutMs: 100 },
    monitoring: { enabled: true, web: true, port: webPort, logDir: path.join(directory, "logs"), ...options.monitoring },
    nodes: [{ name: "test-worker", host: "192.0.2.1", role: "worker" }],
  }));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("VANTA_")) delete env[key];
  Object.assign(env, { HOME: path.join(directory, "home"), VANTA_CONFIG: configFile,
    VANTA_ENV_FILE: path.join(directory, "empty.env"), VANTA_KNOWN_HOSTS: path.join(directory, "known-hosts.json") });
  if (options.stdio !== true) Object.assign(env, { VANTA_HTTP: `127.0.0.1:${mcpPort}`, VANTA_HTTP_TOKEN_FILE: tokenFile });
  if (options.envFile) {
    writeFileSync(env.VANTA_ENV_FILE, `VANTA_HTTP=127.0.0.1:${mcpPort}\nVANTA_HTTP_TOKEN_FILE=${tokenFile}\n`);
    delete env.VANTA_HTTP;
    delete env.VANTA_HTTP_TOKEN_FILE;
  }
  Object.assign(env, options.env);
  let child;
  let stderr = "";
  let stdout = "";
  let stopping;
  const fixture = { directory, mcpPort, webPort, token, tokenFile, configFile, env,
    url: `http://127.0.0.1:${mcpPort}/mcp`,
    get child() { return child; }, get stderr() { return stderr; }, get stdout() { return stdout; },
    async start() {
      child = spawn(process.execPath, [path.join(root, "dist/index.js")], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] });
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { cleanup(); reject(new Error(`Daemon did not become ready: ${stderr}`)); }, 10_000);
        const ready = () => { if (stderr.includes("vantamcpd ready")) { cleanup(); resolve(); } };
        const exited = () => { cleanup(); reject(new Error(`Daemon exited before readiness: ${stderr}`)); };
        const cleanup = () => { clearTimeout(timer); child.stderr.off("data", ready); child.off("exit", exited); };
        child.stderr.on("data", ready);
        child.once("exit", exited);
        child.once("error", reject);
      });
      return fixture;
    },
    stop() {
      stopping ??= (async () => {
        if (!child || child.exitCode !== null || child.signalCode !== null) return;
        const exited = once(child, "exit");
        child.kill("SIGTERM");
        const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
        try {
          const [code, signal] = await exited;
          assert.equal(code, 0, `Unexpected daemon exit (${signal}): ${stderr}`);
        } finally { clearTimeout(timer); }
      })();
      return stopping;
    },
  };
  context.after(async () => { try { await fixture.stop(); } finally { rmSync(directory, { recursive: true, force: true }); } });
  return fixture;
}