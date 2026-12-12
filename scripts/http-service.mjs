import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const service = "vantamcpd.service";
const actions = new Set(["prepare", "install", "start", "stop", "restart", "status", "logs"]);

export function serviceOptions(args) {
  const [action, ...remaining] = args;
  if (!actions.has(action)) throw new Error("Use prepare, install, start, stop, restart, status or logs; see --help.");
  const options = { action };
  const valued = new Set(["config", "token-file", "unit-file", "node", "port"]);
  for (let index = 0; index < remaining.length; index += 1) {
    const name = remaining[index].slice(2);
    if (remaining[index] === "--follow" && action === "logs") { options.follow = true; continue; }
    if (!["prepare", "install"].includes(action) || !remaining[index].startsWith("--") || !valued.has(name)) {
      throw new Error(`Unsupported service option: ${remaining[index]}`);
    }
    const value = remaining[++index];
    if (!value || value.startsWith("--")) throw new Error(`--${name} requires a value.`);
    options[name] = value;
  }
  if (options.port !== undefined && (!/^\d+$/.test(options.port) || Number(options.port) < 1 || Number(options.port) > 65535)) {
    throw new Error("--port must be an integer between 1 and 65535. HTTP remains bound to 127.0.0.1.");
  }
  return options;
}

function quoted(value) {
  if (/[\x00-\x1f\x7f%$]/.test(String(value))) throw new Error("Service paths must not contain control characters, % or $.");
  return JSON.stringify(String(value));
}

export function servicePlan(config, options = {}) {
  const home = options.home ?? homedir();
  const checkout = options.root ?? root;
  const user = options.user ?? userInfo();
  const tokenFile = path.resolve(options.tokenFile ?? path.join(home, ".config/vanta/http-token"));
  const node = options.node ?? (existsSync("/usr/bin/node") ? "/usr/bin/node" : process.execPath);
  const port = options.port ?? 8092;
  const directories = [...new Set([
    path.dirname(config.knownHostsPath),
    ...(config.monitoring.enabled ? [config.monitoring.logDir] : []),
    path.join(home, "vanta-downloads"),
  ])];
  const sourceRoots = (config.sources ?? []).filter((source) => source.enabled && source.access === "read-write").map((source) => {
    if (!source.mountPath) throw new Error(`Source ${source.id} needs an administrator-managed Linux mountPath before service installation.`);
    return path.join(source.mountPath, source.root);
  });
  const writable = [...new Set([path.dirname(config.configPath), ...directories, ...sourceRoots, "/run/vantamcpd"])];
  const unitFile = path.resolve(options.unitFile ?? path.join(checkout, ".vanta", service));
  const lines = [
    "[Unit]", "Description=VantaMCPd shared MCP HTTP daemon", "Wants=network-online.target", "After=network-online.target", "",
    "[Service]", "Type=simple", `User=${user.uid}`, `Group=${user.gid}`,
    `WorkingDirectory=${checkout}`,
    ...Object.entries({ HOME: home, VANTA_CONFIG: config.configPath, VANTA_ENV_FILE: path.join(checkout, ".env"),
      VANTA_KNOWN_HOSTS: config.knownHostsPath, VANTA_HTTP: `127.0.0.1:${port}`, VANTA_HTTP_TOKEN_FILE: tokenFile,
      TMPDIR: "/run/vantamcpd" }).map(([name, value]) => `Environment=${quoted(`${name}=${value}`)}`),
    `ExecStart=${quoted(node)} ${quoted(path.join(checkout, "dist/index.js"))}`,
    "Restart=on-failure", "RestartSec=3", "TimeoutStopSec=15", "UMask=0077",
    "RuntimeDirectory=vantamcpd", "RuntimeDirectoryMode=0700", "NoNewPrivileges=yes", "ProtectSystem=strict",
    "ProtectHome=read-only", "PrivateTmp=yes", "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6",
    `ReadWritePaths=${writable.map(quoted).join(" ")}`, "StandardOutput=journal", "StandardError=journal", "",
    "[Install]", "WantedBy=multi-user.target", "",
  ];
  return { unitFile, unit: lines.join("\n"), tokenFile, node, port, directories, sourceRoots };
}

export function serviceCommands(action, unitFile, follow = false) {
  if (action === "install") return [
    ["sudo", ["install", "-o", "root", "-g", "root", "-m", "0644", unitFile, `/etc/systemd/system/${service}`]],
    ["sudo", ["systemctl", "daemon-reload"]],
    ["sudo", ["systemctl", "enable", service]],
    ["sudo", ["systemctl", "restart", service]],
    ["systemctl", ["status", service, "--no-pager"]],
  ];
  if (action === "logs") return [["sudo", ["journalctl", "-u", service, "-n", "50", ...(follow ? ["--follow"] : ["--no-pager"])]]];
  if (action === "status") return [["systemctl", ["status", service, "--no-pager"]]];
  if (!["start", "stop", "restart"].includes(action)) throw new Error("Unsupported service control action.");
  return [["sudo", ["systemctl", action, service]]];
}

function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.error || result.signal || result.status !== 0) throw new Error(`${command} failed${result.status === null ? "" : ` (exit ${result.status})`}.`);
}

export async function main(args) {
  if (args.includes("--help")) {
    console.log("Usage: node scripts/http-service.mjs <prepare|install|start|stop|restart|status|logs> [options]\n" +
      "prepare/install: --config PATH --token-file PATH --unit-file PATH --node PATH --port PORT\nlogs: --follow\n" +
      "Linux only. Run as the normal Vanta user, not sudo npm. Install/control actions invoke sudo in your terminal.\n" +
      "prepare validates the inventory, creates a private token only if missing, and writes .vanta/vantamcpd.service.\n" +
      "HTTP stays on 127.0.0.1; remote access requires an authenticated proxy. Tokens are never printed.");
    return;
  }
  const options = serviceOptions(args);
  if (process.platform !== "linux") throw new Error("HTTP service helpers currently support Linux systemd hosts only.");
  if (process.getuid() === 0) throw new Error("Run this helper as the normal Vanta user, not with sudo npm.");
  let plan;
  if (["prepare", "install"].includes(options.action)) {
    if (!existsSync(path.join(root, "dist/http.js"))) throw new Error("Run npm ci and npm run build first.");
    const { expandHome, loadConfig } = await import("../dist/config.js");
    const { loadHttpSettings } = await import("../dist/http.js");
    const configFile = path.resolve(expandHome(options.config ?? process.env.VANTA_CONFIG ?? path.join(root, "cluster.config.local.json")));
    accessSync(configFile, constants.R_OK);
    const config = loadConfig(configFile);
    const tokenFile = options["token-file"] ?? process.env.VANTA_HTTP_TOKEN_FILE;
    plan = servicePlan(config, { tokenFile: tokenFile === undefined ? undefined : expandHome(tokenFile),
      unitFile: options["unit-file"] ? expandHome(options["unit-file"]) : undefined,
      node: options.node ? path.resolve(expandHome(options.node)) : undefined, port: options.port ? Number(options.port) : undefined });
    for (const node of config.nodes) accessSync(node.privateKeyPath, constants.R_OK);
    for (const source of plan.sourceRoots) accessSync(source, constants.R_OK | constants.W_OK);
    const version = spawnSync(plan.node, ["--version"], { encoding: "utf8" });
    const match = /^v(\d+)\.(\d+)/.exec(version.stdout ?? "");
    if (version.status !== 0 || !match || Number(match[1]) < 20 || (Number(match[1]) === 20 && Number(match[2]) < 11)) {
      throw new Error("The service requires Node.js 20.11+; select an installed runtime with --node /absolute/path/to/node.");
    }
    for (const directory of [...plan.directories, path.dirname(plan.tokenFile), path.dirname(plan.unitFile)]) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    try { writeFileSync(plan.tokenFile, `${randomBytes(32).toString("hex")}\n`, { flag: "wx", mode: 0o600 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    loadHttpSettings({ VANTA_HTTP: `127.0.0.1:${plan.port}`, VANTA_HTTP_TOKEN_FILE: plan.tokenFile });
    writeFileSync(plan.unitFile, plan.unit, { mode: 0o600 });
    run("systemd-analyze", ["verify", plan.unitFile]);
    console.log(`Prepared ${plan.unitFile}\nInventory: ${config.configPath}\nToken file: ${plan.tokenFile} (contents not printed)\n` +
      `MCP: http://127.0.0.1:${plan.port}/mcp\nAudit logs: ${config.monitoring.enabled ? config.monitoring.logDir : "disabled"}`);
    if (options.action === "prepare") return;
  }
  for (const [command, arguments_] of serviceCommands(options.action, plan?.unitFile, options.follow)) run(command, arguments_);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = 1; });
}