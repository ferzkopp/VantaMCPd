import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { linuxOptions, preparationScript, windowsInvocation } from "../scripts/host-setup.mjs";
import { serviceCommands, serviceOptions, servicePlan } from "../scripts/http-service.mjs";

test("host helpers preserve native Windows switches and translate portable options", () => {
  const command = windowsInvocation("bootstrap", ["--config", "inventory with spaces.json", "--nodes", "storage-a", "-Verify"]);
  assert.ok(command[command.indexOf("-File") + 1].endsWith("bootstrap.ps1"));
  assert.deepEqual(command.slice(-5), ["-ConfigPath", "inventory with spaces.json", "-Nodes", "storage-a", "-Verify"]);
  assert.throws(() => windowsInvocation("unknown", []), /Unknown/);
});

test("Linux setup options are explicit and reject unknown or incomplete switches", () => {
  assert.deepEqual(linuxOptions(["--config", "/tmp/inventory.json", "--nodes", "worker-a,storage-a", "--verify-sources"]),
    { config: "/tmp/inventory.json", nodes: "worker-a,storage-a", "verify-sources": true });
  for (const args of [["--config"], ["--config", "--check"], ["--configure-sources"], ["--unknown"], ["-Check"]]) {
    assert.throws(() => linuxOptions(args), /Unsupported|requires/);
  }
  assert.throws(() => linuxOptions(["--check"], "bootstrap"), /Unsupported/);
  assert.throws(() => linuxOptions(["--verify"], "prepare-nodes"), /Unsupported/);
  assert.throws(() => linuxOptions(["--verify", "--install-baseline"], "bootstrap"), /cannot install/);
});

test("portable setup help performs no enrollment or package operations", () => {
  for (const action of ["prereqs", "bootstrap", "prepare-nodes", "sources"]) {
    const result = spawnSync(process.execPath, ["scripts/host-setup.mjs", action, "--help"], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Windows.*delegates/);
    assert.match(result.stdout, /Linux SMB mounts and credentials are administrator-managed/);
  }
});

test("Linux wrappers retain arguments and remote preparation protects script stdin and sudo environment", () => {
  for (const filename of ["bootstrap", "prepare-nodes", "install-prereqs", "smb-source"]) {
    const script = readFileSync(`scripts/${filename}.sh`, "utf8");
    assert.ok(script.startsWith("#!/bin/sh\nset -eu\n"));
    assert.match(script, /exec node .*host-setup\.mjs.*"\$@"/);
  }
  assert.match(preparationScript, /sudo -n env DEBIAN_FRONTEND=noninteractive/);
  assert.equal(preparationScript.split("\n").filter((line) => line.includes("apt-get") && line.endsWith("</dev/null")).length, 2);
  assert.match(preparationScript, /\[ "\$mode" = install \] \|\| exit 0/);
});

test("Linux wrappers resolve their helper from another working directory", { skip: process.platform !== "linux" }, () => {
  for (const filename of ["bootstrap", "prepare-nodes"]) {
    const result = spawnSync("sh", [path.resolve(`scripts/${filename}.sh`), "--help"], { cwd: tmpdir(), encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage:/);
  }
});

test("Linux preparation check is non-mutating and installed packages are idempotent", { skip: process.platform !== "linux" }, () => {
  const directory = mkdtempSync(path.join(tmpdir(), "vanta-prepare-"));
  const trace = path.join(directory, "sudo-calls");
  const mocks = `hostname() { :; }; uname() { :; }; df() { :; }; free() { :; }
dpkg-query() { if [ "$MISSING" = yes ]; then return 1; fi; printf 'install ok installed'; }
sudo() { printf '%s\\n' "$*" >> "$TRACE"; }
`;
  const run = (mode, missing) => spawnSync("bash", ["-s", "--", mode, "curl", "jq"], {
    input: mocks + preparationScript, encoding: "utf8", env: { ...process.env, HOME: directory, TRACE: trace, MISSING: missing },
  });
  try {
    const checked = run("check", "yes");
    assert.equal(checked.status, 0, checked.stderr);
    assert.match(checked.stdout, /Missing packages: curl jq/);
    assert.equal(existsSync(trace), false);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      assert.equal(run("install", "no").status, 0);
      assert.equal(existsSync(trace), false);
    }
    const installed = run("install", "yes");
    assert.equal(installed.status, 0, installed.stderr);
    const calls = readFileSync(trace, "utf8");
    assert.match(calls, /-n true/);
    assert.match(calls, /-n env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get update/);
    assert.match(calls, /apt-get install .* -- curl jq/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("HTTP service options keep loopback binding explicit and reject unsupported arguments", () => {
  assert.deepEqual(serviceOptions(["install", "--config", "/tmp/config.json", "--port", "18092"]),
    { action: "install", config: "/tmp/config.json", port: "18092" });
  assert.deepEqual(serviceOptions(["logs", "--follow"]), { action: "logs", follow: true });
  for (const args of [[], ["unknown"], ["install", "--host", "0.0.0.0"], ["prepare", "--port", "0"],
    ["prepare", "--port", "65536"], ["prepare", "--port", "NaN"], ["install", "--config"], ["status", "--follow"]]) {
    assert.throws(() => serviceOptions(args));
  }
});

test("HTTP service unit runs as the invoking user with config-derived writable paths", () => {
  const plan = servicePlan({ configPath: "/inventory/cluster.json", knownHostsPath: "/state/known_hosts.json",
    monitoring: { enabled: true, logDir: "/data/logs/vanta" }, sources: [{ id: "share", enabled: true, access: "read-write", mountPath: "/mnt/share", root: "exports" }],
  }, { home: "/home/test user", root: "/srv/vanta checkout", user: { uid: 1234, gid: 5678 }, node: "/usr/bin/node", port: 18092 });
  assert.match(plan.unit, /User=1234\nGroup=5678/);
  assert.match(plan.unit, /VANTA_HTTP=127\.0\.0\.1:18092/);
  assert.match(plan.unit, /NoNewPrivileges=yes\nProtectSystem=strict\nProtectHome=read-only/);
  assert.match(plan.unit, /WorkingDirectory=\/srv\/vanta checkout\n/);
  assert.match(plan.unit, /ExecStart="\/usr\/bin\/node" "\/srv\/vanta checkout\/dist\/index.js"/);
  assert.match(plan.unit, /ReadWritePaths="\/inventory" "\/state" "\/data\/logs\/vanta" "\/home\/test user\/vanta-downloads" "\/mnt\/share\/exports" "\/run\/vantamcpd"/);
  assert.doesNotMatch(plan.unit, /BEGIN.*PRIVATE|Bearer /);
  assert.throws(() => servicePlan({ configPath: "/tmp/config\nInjected=yes", knownHostsPath: "/state/hosts", monitoring: { enabled: false } }), /Service paths/);
});

test("HTTP service control commands are bounded and privilege escalation stays in user terminals", () => {
  assert.deepEqual(serviceCommands("restart"), [["sudo", ["systemctl", "restart", "vantamcpd.service"]]]);
  assert.deepEqual(serviceCommands("status"), [["systemctl", ["status", "vantamcpd.service", "--no-pager"]]]);
  assert.ok(serviceCommands("logs", undefined, true)[0][1].includes("--follow"));
  const install = serviceCommands("install", "/temporary/vantamcpd.service");
  assert.equal(install[0][1].at(-1), "/etc/systemd/system/vantamcpd.service");
  assert.deepEqual(install[3], ["sudo", ["systemctl", "restart", "vantamcpd.service"]]);
  assert.throws(() => serviceCommands("unknown"));
});

test("HTTP service preparation creates private state and preserves its token on repeated runs", {
  skip: process.platform !== "linux" || process.getuid?.() === 0,
}, () => {
  const directory = mkdtempSync(path.join(tmpdir(), "vanta-service-"));
  const home = path.join(directory, "home");
  mkdirSync(home);
  const config = path.join(directory, "inventory.json");
  const key = path.join(directory, "unused-key");
  const unit = path.join(directory, "generated.service");
  writeFileSync(key, "unused test fixture", { mode: 0o600 });
  writeFileSync(config, JSON.stringify({ nodes: [{ name: "test", host: "192.0.2.1" }],
    defaults: { privateKeyPath: key, autoDiscoverHardware: false, autoUpdateModules: false },
    monitoring: { logDir: path.join(directory, "logs") } }));
  const env = { ...process.env, HOME: home, VANTA_KNOWN_HOSTS: path.join(directory, "known-hosts.json") };
  for (const name of ["VANTA_CONFIG", "VANTA_HTTP_TOKEN_FILE"]) delete env[name];
  try {
    const help = spawnSync(process.execPath, ["scripts/http-service.mjs", "--help"], { encoding: "utf8", env });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /Tokens are never printed/);
    const missing = spawnSync(process.execPath, ["scripts/http-service.mjs", "prepare", "--config", path.join(directory, "missing.json"),
      "--unit-file", unit], { encoding: "utf8", env });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /ENOENT/);
    assert.equal(existsSync(unit), false);
    const args = ["scripts/http-service.mjs", "prepare", "--config", config, "--unit-file", unit, "--port", "18092"];
    const prepared = spawnSync(process.execPath, args, { encoding: "utf8", env });
    assert.equal(prepared.status, 0, prepared.stderr);
    const tokenFile = path.join(home, ".config/vanta/http-token");
    const first = readFileSync(tokenFile, "utf8");
    assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
    assert.match(first, /^[0-9a-f]{64}\n$/);
    assert.equal(prepared.stdout.includes(first.trim()), false);
    const repeated = spawnSync(process.execPath, args, { encoding: "utf8", env });
    assert.equal(repeated.status, 0, repeated.stderr);
    assert.equal(readFileSync(tokenFile, "utf8"), first);
    const homeRelative = spawnSync(process.execPath, [path.resolve(args[0]), ...args.slice(1)], {
      cwd: directory, encoding: "utf8", env: { ...env, VANTA_HTTP_TOKEN_FILE: "~/.config/vanta/http-token" },
    });
    assert.equal(homeRelative.status, 0, homeRelative.stderr);
    assert.equal(existsSync(path.join(directory, "~")), false);
    assert.equal(readFileSync(tokenFile, "utf8"), first);
    chmodSync(tokenFile, 0o644);
    const exposed = spawnSync(process.execPath, args, { encoding: "utf8", env });
    assert.equal(exposed.status, 1);
    assert.match(exposed.stderr, /0600 or stricter/);
    assert.equal(readFileSync(tokenFile, "utf8"), first);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});