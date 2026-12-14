import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Duplex, PassThrough } from "node:stream";
import test from "node:test";
import { loadModuleCatalog } from "../dist/modules/catalog.js";
import { evaluateCompatibility } from "../dist/modules/compatibility.js";
import { compareSemanticVersions, ModuleManager } from "../dist/modules/manager.js";
import { parseModuleManifest } from "../dist/modules/manifest.js";
import { SshMcpTransport } from "../dist/modules/ssh-transport.js";
import { nfsClientMountScript } from "../dist/storage.js";

const root = path.resolve(import.meta.dirname, "..");

function node(hardware) {
  return {
    name: "test-node",
    host: "127.0.0.1",
    port: 22,
    user: "test",
    auth: "key",
    privateKeyPath: "unused",
    sudo: "none",
    role: "worker",
    tags: ["worker"],
    connectTimeoutMs: 1000,
    commandTimeoutMs: 1000,
    strictHostKeyChecking: true,
    hardware,
  };
}

function receiptLine(moduleId, version = TEXT_TOOLS_VERSION, installOptions) {
  const receipt = {
    schemaVersion: 1,
    moduleId,
    version,
    installedAt: "2026-09-12T00:00:00.000Z",
    installDirectory: `/opt/vantamcpd/modules/${moduleId}/${version}`,
    currentLink: `/opt/vantamcpd/modules/${moduleId}/current`,
    entrypoint: ["python3", "server.py"],
    files: [],
    runtime: { mode: "on-demand" },
    ...(installOptions ? { installOptions } : {}),
  };
  return `${moduleId}|${Buffer.from(JSON.stringify(receipt)).toString("base64")}\n`;
}

function textToolsPackage() {
  return loadModuleCatalog(path.join(root, "modules")).modules.find((item) => item.manifest.id === "text-tools");
}

/** The catalog is the source of truth; hard-coding it here would break on every module release. */
const TEXT_TOOLS_VERSION = textToolsPackage().manifest.version;

test("compares semantic versions for startup update decisions", () => {
  assert.equal(compareSemanticVersions("0.1.0", "0.2.0"), -1);
  assert.equal(compareSemanticVersions("1.0.0", "1.0.0"), 0);
  assert.equal(compareSemanticVersions("2.0.0", "1.9.9"), 1);
  assert.equal(compareSemanticVersions("1.0.0-beta.2", "1.0.0"), -1);
  assert.equal(compareSemanticVersions("1.0.0-beta.10", "1.0.0-beta.2"), 1);
});

test("startup reconciliation updates only older installations and then removes the old payload", async () => {
  const oldNode = node({});
  const newerNode = { ...node({}), name: "newer-node", host: "127.0.0.2" };
  const cleanupCommands = [];
  const pool = {
    exec: async (_node, command, options) => {
      cleanupCommands.push({ command, options });
      return { node: oldNode.name, host: oldNode.host, ok: true, code: 0, stdout: "", stderr: "", durationMs: 1, truncated: false, timedOut: false };
    },
  };
  const manager = new ModuleManager({ maxConcurrency: 2, nodes: [oldNode, newerNode] }, pool, path.join(root, "modules"));
  manager.installedModules = async () => [
    { node: oldNode.name, reachable: true, count: 1, modules: ["text-tools"], moduleVersions: { "text-tools": "0.1.0" } },
    { node: newerNode.name, reachable: true, count: 1, modules: ["text-tools"], moduleVersions: { "text-tools": "9.9.9" } },
  ];
  manager.install = async (moduleId, targets) => {
    assert.equal(moduleId, "text-tools");
    assert.deepEqual(targets.map((target) => target.name), [oldNode.name]);
    return [{ node: oldNode.name, ok: true, moduleId, version: "0.2.0" }];
  };

  const updates = await manager.updateOutdatedModules();
  assert.deepEqual(updates, [{
    node: oldNode.name,
    moduleId: "text-tools",
    fromVersion: "0.1.0",
    toVersion: "0.2.0",
    updated: true,
    oldVersionRemoved: true,
  }]);
  assert.equal(cleanupCommands.length, 1);
  assert.match(cleanupCommands[0].command, /readlink/);
  assert.match(cleanupCommands[0].command, /text-tools\/0\.1\.0/);
  assert.equal(cleanupCommands[0].options.sudo, true);
});

test("startup updates wait for a module's durable update job before updating the next module", async () => {
  const target = node({});
  const events = [];
  const pool = {
    exec: async () => ({ node: target.name, host: target.host, ok: true, code: 0, stdout: "", stderr: "", durationMs: 1, truncated: false, timedOut: false }),
  };
  const jobs = {
    get: async (jobId) => {
      events.push(`settled ${jobId}`);
      return { jobId, status: jobId === "job-python" ? "succeeded" : "failed", error: "apt lock" };
    },
  };
  const manager = new ModuleManager({ maxConcurrency: 2, nodes: [target] }, pool, path.join(root, "modules"), jobs);
  manager.installedModules = async () => [
    { node: target.name, reachable: true, count: 2, modules: ["python-compute", "text-tools"], moduleVersions: { "python-compute": "0.0.1", "text-tools": "0.0.1" } },
  ];
  manager.install = async (moduleId) => {
    events.push(`install ${moduleId}`);
    return moduleId === "python-compute"
      ? [{ node: target.name, ok: true, moduleId, version: "9.0.0", state: "provisioning", jobId: "job-python" }]
      : [{ node: target.name, ok: true, moduleId, version: "9.0.0" }];
  };

  const updates = await manager.updateOutdatedModules();
  assert.deepEqual(events, ["install python-compute", "settled job-python", "install text-tools"]);
  assert.equal(updates[0].updated, true);
  assert.equal(updates[0].jobId, "job-python");
  assert.equal(updates[1].updated, true);
});

test("loads the text-tools package deterministically", () => {
  const catalog = loadModuleCatalog(path.join(root, "modules"));
  assert.deepEqual(catalog.errors, []);
  assert.deepEqual(catalog.modules.map((item) => item.manifest.id), ["artifact-storage", "browser-retrieval", "corpus-search", "document-ocr", "image-processing", "image-render", "python-compute", "text-tools", "vision-inference"]);
  const textTools = catalog.modules.find((item) => item.manifest.id === "text-tools");
  assert.ok(textTools.files.some((file) => file.relativePath === "server.py"));
  assert.deepEqual(textTools.manifest.deployment, { mode: "replicated", routing: "round-robin" });
  assert.deepEqual(textTools.manifest.runtime, { mode: "on-demand" });
});

test("loads the ARM-first image-processing service contract", () => {
  const catalog = loadModuleCatalog(path.join(root, "modules"));
  assert.deepEqual(catalog.errors, []);
  const imageProcessing = catalog.modules.find((item) => item.manifest.id === "image-processing");
  assert.ok(imageProcessing.files.some((file) => file.relativePath === "policy.xml"));
  assert.equal(imageProcessing.manifest.schemaVersion, 2);
  assert.deepEqual(imageProcessing.manifest.lifecycle.execution, { mode: "job", timeoutMs: 1_800_000 });
  assert.deepEqual(imageProcessing.manifest.deployment, { mode: "replicated", routing: "round-robin" });
  assert.deepEqual(imageProcessing.manifest.runtime, { mode: "service", systemdUnit: "image-processing.service" });
  assert.deepEqual(imageProcessing.manifest.artifactAccess, { read: true, write: true });
  assert.deepEqual(imageProcessing.manifest.compatibility.architectures, ["armhf", "arm64", "amd64"]);
});

test("packages manifest-declared shared files into standalone modules", () => {
  const catalog = loadModuleCatalog(path.join(root, "modules"));
  assert.deepEqual(catalog.errors, []);
  for (const moduleId of ["browser-retrieval", "image-processing", "image-render", "python-compute", "text-tools"]) {
    const modulePackage = catalog.modules.find((item) => item.manifest.id === moduleId);
    assert.deepEqual(modulePackage.manifest.sharedFiles, ["artifact_protocol.py"]);
    assert.equal(modulePackage.files.filter((file) => file.relativePath === "artifact_protocol.py").length, 1);
  }
});

test("accepts singleton module deployment declarations", () => {
  const manifest = textToolsPackage().manifest;
  const parsed = parseModuleManifest({
    ...manifest,
    id: "state-database",
    deployment: { mode: "singleton" },
  });
  assert.deepEqual(parsed.deployment, { mode: "singleton" });
});

test("accepts schema v2 job lifecycle and retained node storage", () => {
  const manifest = textToolsPackage().manifest;
  const parsed = parseModuleManifest({
    ...manifest,
    schemaVersion: 2,
    id: "corpus-search",
    lifecycle: {
      ...manifest.lifecycle,
      execution: { mode: "job", timeoutMs: 21_600_000 },
    },
    persistentData: {
      storage: "node",
      relativePath: "vantamcpd/corpora/corpus-search",
      minFreeMb: 512,
      retainOnUninstall: true,
    },
    installOptions: {
      profileId: {
        type: "string",
        description: "Packaged content profile.",
        values: ["small-arxiv-cs", "medium-arxiv-cs", "large-arxiv-cs"],
        default: "small-arxiv-cs",
      },
      retentionDays: {
        type: "integer",
        description: "Synthetic integer option used to exercise manifest parsing.",
        minimum: 1,
        maximum: 30,
        default: 7,
      },
      categories: {
        type: "string-list",
        description: "Included arXiv categories.",
        minItems: 1,
        maxItems: 50,
        itemPattern: "^[A-Za-z0-9.-]{1,40}$",
      },
    },
    deployment: { mode: "singleton" },
  });
  assert.equal(parsed.schemaVersion, 2);
  assert.equal(parsed.lifecycle.execution.timeoutMs, 21_600_000);
  assert.equal(parsed.persistentData.relativePath, "vantamcpd/corpora/corpus-search");
  assert.equal(parsed.installOptions.profileId.default, "small-arxiv-cs");
  assert.equal(parsed.installOptions.retentionDays.default, 7);
  assert.equal(parsed.installOptions.categories.type, "string-list");
});

test("accepts pattern-validated free-text string install options", () => {
  const manifest = textToolsPackage().manifest;
  const withOption = (option) => parseModuleManifest({
    ...manifest,
    schemaVersion: 2,
    lifecycle: { ...manifest.lifecycle, execution: { mode: "job", timeoutMs: 600_000 } },
    installOptions: { contact: { type: "string", description: "Operator contact.", ...option } },
  });
  assert.equal(withOption({ pattern: "^[a-z@.]{3,20}$", default: "ops@example.org" }).installOptions.contact.pattern, "^[a-z@.]{3,20}$");
  assert.throws(() => withOption({}), /exactly one of values or pattern/);
  assert.throws(() => withOption({ values: ["a"], pattern: "^a$" }), /exactly one of values or pattern/);
  assert.throws(() => withOption({ pattern: "^[a-z]+$", default: "Not Valid" }), /must match pattern/);
  assert.throws(() => withOption({ pattern: "[" }), /valid regular expression/);
});

test("free-text install options are validated before remote work", async () => {
  const target = node({ cpu: { packageArch: "amd64", cores: 4 }, memory: { totalMb: 4096 }, os: { id: "debian", version: "13" }, accelerators: [] });
  const unexpected = async () => {
    throw new Error("no remote work expected");
  };
  const manager = new ModuleManager({ maxConcurrency: 1, nodes: [target] }, { exec: unexpected, execMany: unexpected }, path.join(root, "modules"));
  await assert.rejects(
    manager.install("browser-retrieval", [target], 300_000, { downloadContact: "Mozilla/5.0 (X11; Linux x86_64)" }),
    /downloadContact must be 1 to 200 characters matching/,
  );
});

test("keeps schema v1 manifests unchanged and rejects v2-only fields", () => {
  const manifest = textToolsPackage().manifest;
  assert.equal(manifest.lifecycle.execution, undefined);
  assert.equal(manifest.persistentData, undefined);
  assert.throws(
    () => parseModuleManifest({
      ...manifest,
      persistentData: {
        storage: "node",
        relativePath: "corpus",
        minFreeMb: 10,
        retainOnUninstall: true,
      },
    }),
    /requires schemaVersion 2/,
  );
});

test("allows a job-backed v2 module that keeps no persistent data", () => {
  const manifest = textToolsPackage().manifest;
  const parsed = parseModuleManifest({
    ...manifest,
    schemaVersion: 2,
    id: "example-compute",
    lifecycle: { ...manifest.lifecycle, execution: { mode: "job", timeoutMs: 600_000 } },
  });
  assert.equal(parsed.persistentData, undefined);
  assert.equal(parsed.lifecycle.execution.timeoutMs, 600_000);
  assert.throws(
    () => parseModuleManifest({ ...manifest, schemaVersion: 2 }),
    /is required for schemaVersion 2/,
  );
});

test("requires every module to choose a deployment policy", () => {
  const manifest = textToolsPackage().manifest;
  const { deployment: _deployment, ...withoutDeployment } = manifest;
  assert.throws(() => parseModuleManifest(withoutDeployment), /deployment: Required/);
});

test("accepts boot-persistent service runtime declarations", () => {
  const manifest = textToolsPackage().manifest;
  const parsed = parseModuleManifest({
    ...manifest,
    id: "example-service",
    runtime: { mode: "service", systemdUnit: "example.service" },
  });
  assert.deepEqual(parsed.runtime, { mode: "service", systemdUnit: "example.service" });
});

test("reports malformed packages without hiding valid packages", () => {
  const temporary = mkdtempSync(path.join(tmpdir(), "vanta-modules-"));
  try {
    const invalid = path.join(temporary, "invalid");
    mkdirSync(invalid);
    writeFileSync(path.join(invalid, "module.json"), '{"schemaVersion":2}');
    const catalog = loadModuleCatalog(temporary);
    assert.equal(catalog.modules.length, 0);
    assert.equal(catalog.errors.length, 1);
    assert.match(catalog.errors[0].error, /Invalid module manifest/);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

test("evaluates the current ARM profile without making it a global default", () => {
  const manifest = textToolsPackage().manifest;
  const result = evaluateCompatibility(manifest, node({
    cpu: { arch: "armv7l", packageArch: "armhf", cores: 2 },
    memory: { totalMb: 1000 },
    os: { id: "debian", version: "12" },
    accelerators: [],
  }));
  assert.equal(result.status, "compatible");
});

test("evaluates an x86-64 node through the same manifest", () => {
  const manifest = textToolsPackage().manifest;
  const result = evaluateCompatibility(manifest, node({
    cpu: { arch: "x86_64", packageArch: "amd64", cores: 16 },
    memory: { totalMb: 32768 },
    os: { id: "ubuntu", version: "24.04" },
    accelerators: [],
  }));
  assert.equal(result.status, "compatible");
});

test("evaluates combined RAM and swap separately from the physical RAM floor", () => {
  const base = textToolsPackage().manifest;
  const manifest = parseModuleManifest({
    ...base,
    compatibility: { ...base.compatibility, minRamMb: 900, minRamPlusSwapMb: 2048 },
  });
  const hardware = {
    cpu: { packageArch: "armhf", cores: 2 },
    memory: { totalMb: 1000, swapTotalMb: 7900 },
    os: { id: "debian" },
    accelerators: [],
  };
  assert.equal(evaluateCompatibility(manifest, node(hardware)).status, "compatible");

  hardware.memory.swapTotalMb = 500;
  const insufficient = evaluateCompatibility(manifest, node(hardware));
  assert.equal(insufficient.status, "incompatible");
  assert.match(insufficient.reasons.join("; "), /requires 2048 MB RAM plus swap; node has 1500 MB/);

  delete hardware.memory.swapTotalMb;
  const unknown = evaluateCompatibility(manifest, node(hardware));
  assert.equal(unknown.status, "unknown");
  assert.match(unknown.unknown.join("; "), /total RAM or swap is not recorded/);
});

test("browser-retrieval targets the CPU-only AMD64 VM and rejects ARM workers", () => {
  const catalog = loadModuleCatalog(path.join(root, "modules"));
  const manifest = catalog.modules.find((item) => item.manifest.id === "browser-retrieval").manifest;
  const amd64 = evaluateCompatibility(manifest, node({
    cpu: { arch: "x86_64", packageArch: "amd64", cores: 4 },
    memory: { totalMb: 3921 },
    os: { id: "debian", version: "13" },
    accelerators: [],
  }));
  const arm = evaluateCompatibility(manifest, node({
    cpu: { arch: "armv7l", packageArch: "armhf", cores: 2 },
    memory: { totalMb: 1000 },
    os: { id: "debian", version: "12" },
    accelerators: [],
  }));
  assert.equal(amd64.status, "compatible");
  assert.equal(arm.status, "incompatible");
  assert.match(arm.reasons.join("; "), /architecture armhf is not supported/);
});

test("requires configured storage for persistent-data modules", () => {
  const base = textToolsPackage().manifest;
  const manifest = parseModuleManifest({
    ...base,
    schemaVersion: 2,
    id: "corpus-search",
    lifecycle: { ...base.lifecycle, execution: { mode: "job", timeoutMs: 60_000 } },
    persistentData: { storage: "node", relativePath: "corpora/search", minFreeMb: 512, retainOnUninstall: true },
    deployment: { mode: "singleton" },
  });
  const result = evaluateCompatibility(manifest, node({
    cpu: { packageArch: "armhf", cores: 2 },
    memory: { totalMb: 1000 },
    os: { id: "debian" },
    filesystems: [{ mountpoint: "/", device: "/dev/mmcblk0p1", sizeGb: 14 }],
    accelerators: [],
  }));
  assert.equal(result.status, "incompatible");
  assert.match(result.reasons.join("; "), /node-local storage/);
});

test("corpus-search requires at least 10 GiB of free storage", async () => {
  const target = {
    ...node({
      cpu: { packageArch: "amd64", cores: 8 },
      memory: { totalMb: 16384 },
      os: { id: "debian", version: "12" },
      filesystems: [{ mountpoint: "/", device: "/dev/mmcblk0p1" }, { mountpoint: "/mnt/ssd", device: "/dev/sda1" }],
      accelerators: [],
    }),
    role: "worker+storage",
    tags: ["worker", "storage"],
    storage: { device: "/dev/sda1", mountpoint: "/mnt/ssd", fsType: "ext4", label: "clusterssd", nfs: { enabled: false, network: "10.0.0.0/24", options: "rw,sync,no_subtree_check" } },
  };
  const pool = {
    exec: async () => ({
      node: target.name,
      host: target.host,
      ok: true,
      code: 0,
      stdout: "command_bash|present\ncommand_python3|present\ncommand_sqlite3|present\ndisk_available_mb|1000\nstorage_mounted|yes\nstorage_available_mb|10239\nstorage_writable|yes\nstorage_distinct|yes\n",
      stderr: "",
      durationMs: 1,
      truncated: false,
      timedOut: false,
    }),
  };
  const manager = new ModuleManager({ maxConcurrency: 1 }, pool, path.join(root, "modules"));
  const [result] = await manager.check("corpus-search", [target]);
  assert.equal(result.compatibility.status, "incompatible");
  assert.match(result.compatibility.reasons.join("; "), /requires 10240 MB free storage/);
});

test("matches declared GPU capabilities and rejects an insufficient GPU", () => {
  const base = textToolsPackage().manifest;
  const manifest = {
    ...base,
    compatibility: {
      ...base.compatibility,
      architectures: ["amd64"],
      accelerators: [{ kind: "gpu", vendor: "nvidia", minMemoryMb: 16000, runtime: "cuda", minRuntimeVersion: "12.4" }],
    },
  };
  const capable = node({
    cpu: { packageArch: "amd64", cores: 24 },
    memory: { totalMb: 65536 },
    os: { id: "debian" },
    accelerators: [{ kind: "gpu", vendor: "nvidia", model: "RTX 5090", memoryMb: 32768, runtime: "cuda", runtimeVersion: "12.8" }],
  });
  assert.equal(evaluateCompatibility(manifest, capable).status, "compatible");
  capable.hardware.accelerators[0].memoryMb = 8192;
  assert.equal(evaluateCompatibility(manifest, capable).status, "incompatible");
});

test("does not confuse missing accelerator discovery with no accelerator", () => {
  const base = textToolsPackage().manifest;
  const manifest = { ...base, compatibility: { ...base.compatibility, accelerators: [{ kind: "gpu" }] } };
  const result = evaluateCompatibility(manifest, node({
    cpu: { packageArch: "amd64", cores: 8 },
    memory: { totalMb: 16384 },
    os: { id: "debian" },
  }));
  assert.equal(result.status, "unknown");
  assert.match(result.unknown[0], /accelerator inventory/);
});

test("live preflight rejects missing commands and insufficient disk", async () => {
  const target = node({
    cpu: { packageArch: "amd64", cores: 8 },
    memory: { totalMb: 16384 },
    os: { id: "debian", version: "12" },
    accelerators: [],
  });
  const pool = {
    execMany: async () => [{
      node: target.name,
      host: target.host,
      ok: true,
      code: 0,
      stdout: "command_bash|present\ncommand_python3|missing\ncommand_rg|missing\ncommand_jq|missing\ncommand_awk|missing\ncommand_sed|missing\ndisk_available_mb|10\n",
      stderr: "",
      durationMs: 1,
      truncated: false,
      timedOut: false,
    }],
  };
  const manager = new ModuleManager({ maxConcurrency: 1 }, pool, path.join(root, "modules"));
  const [result] = await manager.check("text-tools", [target]);
  assert.equal(result.compatibility.status, "incompatible");
  assert.deepEqual(result.missingCommands, ["python3", "rg", "jq", "awk", "sed"]);
  assert.match(result.compatibility.reasons.join("\n"), /missing required commands/);
  assert.match(result.compatibility.reasons.join("\n"), /40 MB free on the root filesystem/);
});

test("install provisions declared apt dependencies when required commands are missing", async () => {
  const target = node({
    cpu: { packageArch: "amd64", cores: 8 },
    memory: { totalMb: 16384 },
    os: { id: "debian", version: "12" },
    accelerators: [],
  });
  const ok = (stdout = "") => ({
    node: target.name, host: target.host, ok: true, code: 0, stdout, stderr: "",
    durationMs: 1, truncated: false, timedOut: false,
  });
  const commands = [];
  const pool = {
    execMany: async () => [ok("command_bash|present\ncommand_python3|present\ncommand_rg|missing\ncommand_jq|present\ncommand_awk|present\ncommand_sed|present\ndisk_available_mb|1000\n")],
    exec: async (_node, command, options = {}) => {
      commands.push({ command, options });
      return { ...ok(), ok: false, code: 100, stderr: "package unavailable" };
    },
  };
  const manager = new ModuleManager({ maxConcurrency: 1 }, pool, path.join(root, "modules"));
  let inventoryChanges = 0;
  manager.onInventoryChanged(() => { inventoryChanges += 1; });
  const [result] = await manager.install("text-tools", [target]);
  assert.equal(result.ok, false);
  assert.equal(inventoryChanges, 0);
  assert.match(result.error, /apt dependency installation failed/);
  assert.equal(commands.length, 1);
  assert.match(commands[0].command, /apt-get .*--no-upgrade install/);
  assert.match(commands[0].command, /'ripgrep'/);
  assert.equal(commands[0].options.sudo, true);
});

test("install stages, verifies, installs, writes a receipt, and cleans up", async () => {
  const target = node({
    cpu: { packageArch: "amd64", cores: 8 },
    memory: { totalMb: 16384 },
    os: { id: "debian", version: "12" },
    accelerators: [],
  });
  const catalog = loadModuleCatalog(path.join(root, "modules"));
  const textTools = catalog.modules.find((item) => item.manifest.id === "text-tools");
  const files = textTools.files;
  const commands = [];
  const uploads = [];
  let sftpEnded = false;
  const ok = (stdout = "") => ({
    node: target.name,
    host: target.host,
    ok: true,
    code: 0,
    stdout,
    stderr: "",
    durationMs: 1,
    truncated: false,
    timedOut: false,
  });
  const pool = {
    execMany: async () => [ok("command_bash|present\ncommand_python3|present\ncommand_rg|present\ncommand_jq|present\ncommand_awk|present\ncommand_sed|present\ndisk_available_mb|1000\n")],
    exec: async (_node, command, options = {}) => {
      commands.push({ command, options });
      if (command.includes("sha256sum")) {
        return ok(files.map((file) => `${file.relativePath}|${file.sha256}`).join("\n"));
      }
      return ok();
    },
    sftp: async () => ({
      fastPut: (localPath, remotePath, callback) => {
        uploads.push({ localPath, remotePath });
        callback(null);
      },
      end: () => { sftpEnded = true; },
    }),
  };
  const manager = new ModuleManager({ maxConcurrency: 1 }, pool, path.join(root, "modules"));
  let inventoryChanges = 0;
  manager.onInventoryChanged(() => { inventoryChanges += 1; });
  manager.catalog.modules.find((item) => item.manifest.id === "text-tools").manifest.runtime = { mode: "service", systemdUnit: "server.py" };
  const [result] = await manager.install("text-tools", [target]);
  assert.equal(result.ok, true);
  assert.equal(inventoryChanges, 1);
  assert.equal(uploads.length, files.length);
  assert.equal(sftpEnded, true);
  assert.ok(commands.some((entry) => entry.command.includes("apt-get") && entry.command.includes("'python3-inflect'") && entry.options.sudo === true));
  assert.ok(commands.some((entry) => entry.command.includes("bash 'install.sh'") && entry.options.sudo === true && entry.options.env.VANTA_MODULE_RUN_AS === target.user));
  assert.ok(commands.some((entry) => entry.command.includes(`chown -R root:root '/opt/vantamcpd/modules/text-tools/${TEXT_TOOLS_VERSION}'`) && entry.options.sudo === true));
  assert.ok(commands.some((entry) => entry.command.includes("systemctl enable 'vantamcpd-text-tools.service'") && entry.options.sudo === true));
  assert.ok(commands.some((entry) => entry.command.includes("systemctl restart 'vantamcpd-text-tools.service'") && entry.command.includes("systemctl is-active --quiet 'vantamcpd-text-tools.service'")));
  assert.ok(commands.some((entry) => entry.command.includes("/var/lib/vantamcpd/modules/text-tools.json") && entry.options.sudo === true));
  assert.ok(commands.some((entry) => entry.command.includes("rollback()") && entry.options.sudo === true));
  assert.ok(commands.some((entry) => entry.command.includes("rollback_service()") && entry.command.includes("receipt_backup=$(mktemp)") && entry.command.includes("unit_backup=$(mktemp)")));
  assert.match(commands.at(-1).command, /^rm -rf -- /);
});

test("schema v2 installation submits a durable job after verified staging", async () => {
  const target = {
    ...node({
      cpu: { packageArch: "amd64", cores: 8 },
      memory: { totalMb: 16384 },
      os: { id: "debian", version: "12" },
      filesystems: [{ mountpoint: "/", device: "/dev/mmcblk0p1" }, { mountpoint: "/mnt/ssd", device: "/dev/sda1" }],
      accelerators: [],
    }),
    role: "worker+storage",
    tags: ["worker", "storage"],
    storage: { device: "/dev/sda1", mountpoint: "/mnt/ssd", fsType: "ext4", label: "clusterssd", nfs: { enabled: false, network: "10.0.0.0/24", options: "rw,sync,no_subtree_check" } },
  };
  const corpus = loadModuleCatalog(path.join(root, "modules")).modules.find((item) => item.manifest.id === "corpus-search");
  const commands = [];
  const ok = (stdout = "") => ({ node: target.name, host: target.host, ok: true, code: 0, stdout, stderr: "", durationMs: 1, truncated: false, timedOut: false });
  const pool = {
    execMany: async () => [ok("")],
    exec: async (_node, command, options = {}) => {
      commands.push({ command, options });
      if (command.includes("storage_mountpoint=")) {
        return ok("command_bash|present\ncommand_python3|present\ncommand_sqlite3|present\ndisk_available_mb|1000\nstorage_mounted|yes\nstorage_available_mb|20000\nstorage_writable|yes\nstorage_distinct|yes\n");
      }
      if (command.includes("sha256sum")) return ok(corpus.files.map((file) => `${file.relativePath}|${file.sha256}`).join("\n"));
      return ok();
    },
    sftp: async () => ({ fastPut: (_local, _remote, callback) => callback(null), end: () => void 0 }),
  };
  const submitted = [];
  const jobs = {
    submit: async (targetNode, input) => {
      submitted.push({ targetNode, input });
      return { jobId: "12345678-1234-4234-8234-123456789abc", status: "queued" };
    },
    list: async () => ({ jobs: [], unreachableNodes: [], invalidStates: [] }),
  };
  const manager = new ModuleManager({
    maxConcurrency: 1,
    nodes: [target],
    modules: { "corpus-search": { installOptions: { profileIds: ["medium-arxiv-cs"] } } },
  }, pool, path.join(root, "modules"), jobs);
  const [result] = await manager.install("corpus-search", [target], 300_000, {
    categories: ["cs.AI", "cs.LG"],
  });
  assert.equal(result.ok, true);
  assert.equal(result.state, "provisioning");
  assert.equal(result.jobId, "12345678-1234-4234-8234-123456789abc");
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].input.kind, "module-install");
  assert.equal(submitted[0].input.environment.VANTA_MODULE_DATA_DIR, "/mnt/ssd/vantamcpd/corpora/corpus-search");
  assert.equal(submitted[0].input.environment.VANTA_MODULE_OPTION_PROFILE_IDS, '["medium-arxiv-cs"]');
  assert.equal(submitted[0].input.environment.VANTA_MODULE_OPTION_TARGET_RECORDS, undefined);
  assert.equal(submitted[0].input.environment.VANTA_MODULE_OPTION_CATEGORIES, '["cs.AI","cs.LG"]');
  // The receipt records what the node was installed with, so the control plane can report it later.
  // A job-backed install carries its lifecycle script, and the receipt inside it, into the durable job.
  const staged = commands.map((entry) => entry.command).find((command) => command.includes("module-staging"));
  const script = Buffer.from(/printf '%s' '([A-Za-z0-9+/=]+)' \| base64 -d >/.exec(staged ?? "")?.[1] ?? "", "base64").toString("utf8");
  const encoded = /printf '%s' '([A-Za-z0-9+/=]+)' \| base64 -d > "\$tmp"/.exec(script);
  assert.ok(encoded, "the install writes an encoded receipt");
  const written = JSON.parse(Buffer.from(encoded[1], "base64").toString("utf8"));
  assert.deepEqual(written.installOptions, { profileIds: ["medium-arxiv-cs"], categories: ["cs.AI", "cs.LG"] });
  assert.ok(commands.some((entry) => entry.command.includes("/var/lib/vantamcpd/module-staging/corpus-search-")));
  assert.ok(!commands.at(-1).command.startsWith("rm -rf -- /tmp/vantamcpd-corpus-search-"));

  await assert.rejects(
    manager.install("corpus-search", [target], 300_000, { profileIds: ["unsupported-arxiv-cs"] }),
    /profileIds must contain only: small-arxiv-cs, medium-arxiv-cs, large-arxiv-cs, wikipedia-en-titles/,
  );
});

test("per-node install options override the cluster-wide defaults", async () => {
  const target = {
    ...node({
      cpu: { packageArch: "amd64", cores: 8 },
      memory: { totalMb: 16384 },
      os: { id: "debian", version: "12" },
      filesystems: [{ mountpoint: "/", device: "/dev/mmcblk0p1" }, { mountpoint: "/mnt/ssd", device: "/dev/sda1" }],
      accelerators: [],
    }),
    role: "worker+storage",
    tags: ["worker", "storage"],
    storage: { device: "/dev/sda1", mountpoint: "/mnt/ssd", fsType: "ext4", label: "clusterssd", nfs: { enabled: false, network: "10.0.0.0/24", options: "rw,sync,no_subtree_check" } },
  };
  const corpus = loadModuleCatalog(path.join(root, "modules")).modules.find((item) => item.manifest.id === "corpus-search");
  const ok = (stdout = "") => ({ node: target.name, host: target.host, ok: true, code: 0, stdout, stderr: "", durationMs: 1, truncated: false, timedOut: false });
  const pool = {
    execMany: async () => [ok("")],
    exec: async (_node, command) => {
      if (command.includes("storage_mountpoint=")) {
        return ok("command_bash|present\ncommand_python3|present\ncommand_sqlite3|present\ndisk_available_mb|1000\nstorage_mounted|yes\nstorage_available_mb|20000\nstorage_writable|yes\nstorage_distinct|yes\n");
      }
      if (command.includes("sha256sum")) return ok(corpus.files.map((file) => `${file.relativePath}|${file.sha256}`).join("\n"));
      return ok();
    },
    sftp: async () => ({ fastPut: (_local, _remote, callback) => callback(null), end: () => void 0 }),
  };
  const submitted = [];
  const jobs = {
    submit: async (targetNode, input) => {
      submitted.push({ targetNode, input });
      return { jobId: "12345678-1234-4234-8234-123456789abc", status: "queued" };
    },
    list: async () => ({ jobs: [], unreachableNodes: [], invalidStates: [] }),
  };
  const manager = new ModuleManager({
    maxConcurrency: 1,
    nodes: [target],
    modules: {
      "corpus-search": {
        installOptions: { profileIds: ["small-arxiv-cs"] },
        nodes: { [target.name]: { installOptions: { profileIds: ["large-arxiv-cs", "wikipedia-en-titles"] } } },
      },
    },
  }, pool, path.join(root, "modules"), jobs);

  const [result] = await manager.install("corpus-search", [target], 300_000);
  assert.equal(result.ok, true);
  assert.equal(submitted[0].input.environment.VANTA_MODULE_OPTION_PROFILE_IDS, '["large-arxiv-cs","wikipedia-en-titles"]');

  // An explicit tool argument still wins over both configured layers.
  await manager.install("corpus-search", [target], 300_000, { profileIds: ["medium-arxiv-cs"] });
  assert.equal(submitted[1].input.environment.VANTA_MODULE_OPTION_PROFILE_IDS, '["medium-arxiv-cs"]');
});

test("persistent data purge requires uninstall and a module marker", async () => {
  const target = {
    ...node({}),
    role: "worker+storage",
    tags: ["worker", "storage"],
    storage: { device: "/dev/sda1", mountpoint: "/mnt/ssd", fsType: "ext4", label: "clusterssd", nfs: { enabled: false, network: "10.0.0.0/24", options: "rw,sync,no_subtree_check" } },
  };
  const commands = [];
  const ok = (stdout = "") => ({ node: target.name, host: target.host, ok: true, code: 0, stdout, stderr: "", durationMs: 1, truncated: false, timedOut: false });
  const pool = {
    execMany: async () => [ok("")],
    exec: async (_node, command) => {
      commands.push(command);
      return ok("__REMOVED__");
    },
  };
  const jobs = { list: async () => ({ jobs: [], unreachableNodes: [], invalidStates: [] }) };
  const manager = new ModuleManager({ maxConcurrency: 1, nodes: [target] }, pool, path.join(root, "modules"), jobs);
  const result = await manager.purgeData("corpus-search", target);
  assert.deepEqual(result, { node: target.name, moduleId: "corpus-search", removed: true });
  assert.match(commands[0], /^set -e;/);
  assert.match(commands[0], /\.vantamcpd-module/);
  assert.match(commands[0], /vantamcpd\/corpora\/corpus-search/);
  assert.match(commands[0], /test ! -L/);
});

test("uninstall validates the receipt before removing its payload and state", async () => {
  const target = node({
    cpu: { packageArch: "amd64", cores: 8 },
    memory: { totalMb: 16384 },
    os: { id: "debian", version: "12" },
    accelerators: [],
  });
  const commands = [];
  const receipt = {
    schemaVersion: 1,
    moduleId: "text-tools",
    version: "0.2.0",
    installedAt: "2026-09-12T00:00:00.000Z",
    installDirectory: "/opt/vantamcpd/modules/text-tools/0.2.0",
    currentLink: "/opt/vantamcpd/modules/text-tools/current",
    entrypoint: ["python3", "server.py"],
    files: [],
    runtime: { mode: "service", systemdUnit: "server.py" },
  };
  const ok = (stdout = "") => ({
    node: target.name,
    host: target.host,
    ok: true,
    code: 0,
    stdout,
    stderr: "",
    durationMs: 1,
    truncated: false,
    timedOut: false,
  });
  const pool = {
    exec: async (_node, command, options = {}) => {
      commands.push({ command, options });
      return commands.length === 1 ? ok(JSON.stringify(receipt)) : ok();
    },
  };
  const manager = new ModuleManager({ maxConcurrency: 1 }, pool, path.join(root, "modules"));
  let inventoryChanges = 0;
  manager.onInventoryChanged(() => { inventoryChanges += 1; });
  manager.catalog.modules.find((item) => item.manifest.id === "text-tools").manifest.runtime = receipt.runtime;
  const [result] = await manager.uninstall("text-tools", [target]);
  assert.deepEqual(result, {
    node: "test-node",
    ok: true,
    moduleId: "text-tools",
    version: "0.2.0",
    removed: true,
  });
  assert.equal(inventoryChanges, 1);
  assert.equal(commands.length, 2);
  assert.ok(commands[1].options.sudo);
  assert.match(commands[1].command, /uninstall\.sh/);
  assert.match(commands[1].command, /text-tools\.json/);
  assert.match(commands[1].command, /systemctl disable --now 'vantamcpd-text-tools\.service'/);
});

test("SSH MCP transport frames messages and enforces request limits", async () => {
  const writes = [];
  class MockChannel extends Duplex {
    stderr = new PassThrough();
    _read() {}
    _write(chunk, _encoding, callback) {
      writes.push(chunk.toString("utf8"));
      callback();
    }
    close() {
      this.emit("close");
    }
  }
  const channel = new MockChannel();
  const transport = new SshMcpTransport(async () => channel, { maxInputBytes: 128, maxOutputBytes: 256 });
  const received = [];
  transport.onmessage = (message) => received.push(message);
  await transport.start();
  await transport.send({ jsonrpc: "2.0", id: 1, method: "ping" });
  channel.push('{"jsonrpc":"2.0","id":1,"result":{}}\n');
  assert.equal(writes.length, 1);
  assert.equal(received[0].id, 1);
  for (let index = 0; index < 20; index++) channel.push(`{"jsonrpc":"2.0","id":${index + 10},"result":{}}\n`);
  assert.equal(received.length, 21, "the response budget applies per message, not across a reusable session");
  await assert.rejects(
    transport.send({ jsonrpc: "2.0", id: 2, method: "ping", params: { value: "x".repeat(128) } }),
    /exceeds 128 bytes/,
  );
  channel.stderr.write("diagnostic");
  assert.equal(transport.stderr, "diagnostic");
  let oversized;
  transport.onerror = (error) => { oversized = error; };
  channel.push("x".repeat(257));
  assert.match(oversized.message, /exceeds 256 bytes/);
  channel.close();
});

test("module manager lists and calls only advertised tools over SSH MCP", async () => {
  const target = node({
    cpu: { packageArch: "amd64", cores: 8 },
    memory: { totalMb: 16384 },
    os: { id: "debian", version: "12" },
    accelerators: [],
  });
  const replica = { ...target, name: "replica-node", host: "127.0.0.2" };
  const receipt = {
    schemaVersion: 1,
    moduleId: "text-tools",
    version: TEXT_TOOLS_VERSION,
    installedAt: "2026-09-12T00:00:00.000Z",
    installDirectory: `/opt/vantamcpd/modules/text-tools/${TEXT_TOOLS_VERSION}`,
    currentLink: "/opt/vantamcpd/modules/text-tools/current",
    entrypoint: ["python3", "server.py"],
    files: [],
  };
  const ok = (stdout = "") => ({
    node: target.name,
    host: target.host,
    ok: true,
    code: 0,
    stdout,
    stderr: "",
    durationMs: 1,
    truncated: false,
    timedOut: false,
  });
  class ModuleChannel extends Duplex {
    stderr = new PassThrough();
    closed = false;
    _read() {}
    _write(chunk, _encoding, callback) {
      for (const line of chunk.toString("utf8").trim().split("\n")) {
        const request = JSON.parse(line);
        if (request.id === undefined) continue;
        let result;
        if (request.method === "initialize") {
          result = {
            protocolVersion: request.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "vanta-text-tools", version: TEXT_TOOLS_VERSION },
          };
        } else if (request.method === "tools/list") {
          result = { tools: [
            { name: "regex_extract", description: "test", inputSchema: { type: "object" } },
            { name: "fail", description: "test error", inputSchema: { type: "object" } },
          ] };
        } else if (request.params.name === "fail") {
          result = { content: [{ type: "text", text: "invalid input" }], isError: true };
        } else {
          result = { content: [{ type: "text", text: '{"matches":[]}' }], structuredContent: { matches: [] } };
        }
        this.push(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
      }
      callback();
    }
    close() {
      if (this.closed) return;
      this.closed = true;
      this.push(null);
      this.emit("close");
    }
    end() {
      this.close();
      return this;
    }
  }
  const opened = [];
  const pool = {
    exec: async (_node, command) => command.startsWith("cat ") ? ok(JSON.stringify(receipt)) : ok(),
    execMany: async () => [
      ok(receiptLine("text-tools")),
      { ...ok(receiptLine("text-tools")), node: replica.name, host: replica.host },
    ],
    openProcess: async (selectedNode, command, options) => {
      opened.push({ node: selectedNode.name, command, options });
      return new ModuleChannel();
    },
  };
  const manager = new ModuleManager({ maxConcurrency: 1, nodes: [target, replica] }, pool, path.join(root, "modules"));
  const listed = await manager.listTools("text-tools", target);
  assert.deepEqual(listed.tools.map((tool) => tool.name), ["regex_extract", "fail"]);
  assert.equal("inputSchema" in listed.tools[0], false);
  assert.equal(listed.server.name, "vanta-text-tools");
  assert.equal(listed.selection, "explicit");
  assert.deepEqual(listed.deployment, { mode: "replicated", routing: "round-robin" });
  const called = await manager.callTool("text-tools", target, "regex_extract", { text: "x", pattern: "x" });
  assert.equal(called.ok, true);
  assert.equal(called.node, "test-node");
  assert.equal(called.moduleVersion, TEXT_TOOLS_VERSION);
  assert.equal(called.selection, "explicit");
  assert.deepEqual(called.output, { matches: [] });
  assert.equal(opened.length, 2);
  assert.equal(opened[0].command, "'python3' 'server.py'");
  assert.equal(opened[0].options.cwd, receipt.installDirectory);
  assert.equal(opened[0].options.env, undefined);

  target.storage = {
    device: "/dev/sda1",
    mountpoint: "/mnt/ssd",
    fsType: "ext4",
    label: "clusterssd",
    nfs: { enabled: false, network: "10.0.0.0/24", options: "rw,sync,no_subtree_check" },
  };
  manager.catalog.modules.find((item) => item.manifest.id === "text-tools").manifest.persistentData = {
    storage: "node",
    relativePath: "vantamcpd/corpora/text-tools",
    minFreeMb: 1,
    retainOnUninstall: true,
  };
  await manager.listTools("text-tools", target);
  assert.deepEqual(opened[2].options.env, {
    VANTA_MODULE_DATA_DIR: "/mnt/ssd/vantamcpd/corpora/text-tools",
    VANTA_MODULE_DATA_MOUNT: "/mnt/ssd",
    VANTA_MODULE_RUN_AS: "test",
  });
  manager.catalog.modules.find((item) => item.manifest.id === "text-tools").manifest.persistentData = undefined;

  const firstRouted = await manager.callTool("text-tools", undefined, "regex_extract", {});
  const secondRouted = await manager.callTool("text-tools", undefined, "regex_extract", {});
  assert.equal(firstRouted.node, "test-node");
  assert.equal(secondRouted.node, "replica-node");
  assert.equal(firstRouted.selection, "automatic");
  assert.deepEqual(opened.slice(3, 5).map((entry) => entry.node), ["test-node", "replica-node"]);
  const failed = await manager.callTool("text-tools", target, "fail", {});
  assert.equal(failed.ok, false);
  assert.equal(failed.output, "invalid input");
  await assert.rejects(
    manager.callTool("text-tools", target, "not_advertised", {}),
    /does not advertise tool/,
  );
  const targeted = await manager.listTools("text-tools", target, "regex_extract");
  assert.deepEqual(targeted.tools, [
    { name: "regex_extract", description: "test", inputSchema: { type: "object" }, execution: "immediate" },
  ]);
  const withSchemas = await manager.listTools("text-tools", target, undefined, true);
  assert.equal("inputSchema" in withSchemas.tools[0], true);
  await assert.rejects(
    manager.listTools("text-tools", target, "not_advertised"),
    /Available tools: fail, regex_extract/,
  );
});

test("singleton installation rejects an existing instance on another node", async () => {
  const first = node({});
  const second = { ...node({}), name: "second-node", host: "127.0.0.2" };
  const result = (target, stdout) => ({
    node: target.name,
    host: target.host,
    ok: true,
    code: 0,
    stdout,
    stderr: "",
    durationMs: 1,
    truncated: false,
    timedOut: false,
  });
  const manager = new ModuleManager(
    { maxConcurrency: 2, nodes: [first, second] },
    { execMany: async () => [result(first, ""), result(second, receiptLine("text-tools"))] },
    path.join(root, "modules"),
  );
  manager.catalog.modules.find((item) => item.manifest.id === "text-tools").manifest.deployment = { mode: "singleton" };

  await assert.rejects(manager.install("text-tools", [first]), /already installed on second-node/);
});

test("singleton installation fails closed when cluster placement cannot be verified", async () => {
  const first = node({});
  const second = { ...node({}), name: "offline-node", host: "127.0.0.2" };
  const manager = new ModuleManager(
    { maxConcurrency: 2, nodes: [first, second] },
    {
      execMany: async () => [
        { node: first.name, host: first.host, ok: true, code: 0, stdout: "", stderr: "", durationMs: 1, truncated: false, timedOut: false },
        { node: second.name, host: second.host, ok: false, code: null, stdout: "", stderr: "", error: "offline", durationMs: 1, truncated: false, timedOut: false },
      ],
    },
    path.join(root, "modules"),
  );
  manager.catalog.modules.find((item) => item.manifest.id === "text-tools").manifest.deployment = { mode: "singleton" };

  await assert.rejects(manager.install("text-tools", [first]), /unreachable nodes: offline-node/);
});

test("concurrent singleton installations are serialized per module", async () => {
  const first = node({});
  const second = { ...node({}), name: "second-node", host: "127.0.0.2" };
  const manager = new ModuleManager(
    { maxConcurrency: 2, nodes: [first, second] },
    {},
    path.join(root, "modules"),
  );
  const modulePackage = manager.catalog.modules.find((item) => item.manifest.id === "text-tools");
  modulePackage.manifest.deployment = { mode: "singleton" };
  let installedNode;
  manager.installedModules = async () => [first, second].map((target) => ({
    node: target.name,
    reachable: true,
    count: installedNode === target.name ? 1 : 0,
    modules: installedNode === target.name ? ["text-tools"] : [],
  }));
  manager.check = async (_moduleId, targets) => targets.map((target) => ({
    node: target.name,
    reachable: true,
    compatibility: { status: "compatible", reasons: [], unknown: [] },
  }));
  manager.installAptDependencies = async () => ({ ok: true });
  manager.installOnNode = async (_package, target) => {
    await new Promise((resolve) => setImmediate(resolve));
    installedNode = target.name;
    return { node: target.name, ok: true, moduleId: "text-tools", version: modulePackage.manifest.version };
  };

  const [firstInstall, secondInstall] = await Promise.allSettled([
    manager.install("text-tools", [first]),
    manager.install("text-tools", [second]),
  ]);
  assert.equal(firstInstall.status, "fulfilled");
  assert.equal(secondInstall.status, "rejected");
  assert.match(secondInstall.reason.message, /already installed on test-node/);
});

test("distinguishes a pending version update from a corrupted installation", async () => {
  const target = node({
    cpu: { cores: 4, arch: "x86_64", packageArch: "amd64" },
    memory: { totalMb: 16384 },
    os: { id: "debian", version: "12" },
    accelerators: [],
  });
  const stale = {
    schemaVersion: 1,
    moduleId: "text-tools",
    version: "0.0.1",
    installedAt: "2026-09-12T00:00:00.000Z",
    installDirectory: "/opt/vantamcpd/modules/text-tools/0.0.1",
    currentLink: "/opt/vantamcpd/modules/text-tools/current",
    entrypoint: ["python3", "server.py"],
    files: [],
  };
  const reply = (stdout) => ({
    node: target.name,
    host: target.host,
    ok: true,
    code: 0,
    stdout,
    stderr: "",
    durationMs: 1,
    truncated: false,
    timedOut: false,
  });
  const receiptFor = (receipt) => ({
    exec: async (_node, command) => reply(command.startsWith("cat ") ? JSON.stringify(receipt) : ""),
    execMany: async () => [reply(receiptLine("text-tools", receipt.version))],
    openProcess: async () => { throw new Error("must not launch a mismatched module"); },
  });

  const older = new ModuleManager({ maxConcurrency: 1, nodes: [target] }, receiptFor(stale), path.join(root, "modules"));
  await assert.rejects(
    () => older.callTool("text-tools", target, "regex_extract", {}),
    /is running 0\.0\.1 and the catalog provides .*a version update is in progress/s,
  );

  const ahead = { ...stale, version: "99.0.0", installDirectory: "/opt/vantamcpd/modules/text-tools/99.0.0" };
  const newer = new ModuleManager({ maxConcurrency: 1, nodes: [target] }, receiptFor(ahead), path.join(root, "modules"));
  await assert.rejects(
    () => newer.callTool("text-tools", target, "regex_extract", {}),
    /is newer than the local catalog version/,
  );

  // A path that does not belong to the receipt's own version is a real inconsistency, not an update.
  const broken = { ...stale, version: TEXT_TOOLS_VERSION, installDirectory: "/opt/vantamcpd/modules/text-tools/elsewhere" };
  const corrupt = new ModuleManager({ maxConcurrency: 1, nodes: [target] }, receiptFor(broken), path.join(root, "modules"));
  await assert.rejects(
    () => corrupt.callTool("text-tools", target, "regex_extract", {}),
    /receipt on test-node is inconsistent with the local catalog/,
  );
});

test("reads display-only module reports for installed modules and ignores invalid or orphaned ones", async () => {
  const target = node({});
  const line = (id, value) => `@report:${id}|${Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64")}\n`;
  const valid = { schemaVersion: 1, updatedAt: "2026-10-23T16:00:00Z", summary: { benchmark: "640x480 in 35.6 s" }, details: { threads: 4 } };
  const manager = new ModuleManager(
    { maxConcurrency: 1 },
    {
      execMany: async () => [{
        node: target.name, host: target.host, ok: true, code: 0, durationMs: 1, truncated: false, timedOut: false, stderr: "",
        stdout: receiptLine("text-tools") + receiptLine("science-corpus", "1.4.2") + line("text-tools", valid) +
          line("science-corpus", { ...valid, summary: { "Bad Label!": "x" } }) + line("orphan-module", valid) + line("../escape", valid),
      }],
    },
    path.join(root, "modules"),
  );
  const [inventory] = await manager.installedModules([target]);
  assert.deepEqual(inventory.moduleReports, { "text-tools": valid });
  assert.deepEqual(inventory.modules, ["science-corpus", "text-tools"]);
  assert.equal(inventory.invalidReceipts, undefined);
  const listing = await manager.list([target]);
  assert.deepEqual(listing.modules.find((item) => item.id === "text-tools").nodes[0].report, valid);
});

test("discovers installed module receipt counts per node", async () => {
  const first = node({});
  const second = { ...node({}), name: "offline-node", host: "127.0.0.2" };
  const ok = {
    node: first.name,
    host: first.host,
    ok: true,
    code: 0,
    stdout: receiptLine("text-tools") + receiptLine("science-corpus", "1.4.2", { profileIds: ["large-arxiv-cs"] }) + receiptLine("text-tools"),
    stderr: "",
    durationMs: 1,
    truncated: false,
    timedOut: false,
  };
  const failed = { ...ok, node: second.name, host: second.host, ok: false, code: null, stdout: "", error: "offline" };
  const manager = new ModuleManager(
    { maxConcurrency: 2 },
    { execMany: async () => [ok, failed] },
    path.join(root, "modules"),
  );
  const inventory = await manager.installedModules([first, second]);
  assert.deepEqual(inventory[0], {
    node: "test-node",
    reachable: true,
    count: 2,
    modules: ["science-corpus", "text-tools"],
    moduleVersions: { "text-tools": TEXT_TOOLS_VERSION, "science-corpus": "1.4.2" },
    moduleOptions: { "science-corpus": { profileIds: ["large-arxiv-cs"] } },
  });
  assert.deepEqual(inventory[1], {
    node: "offline-node",
    reachable: false,
    error: "offline",
  });
  const listing = await manager.list([first, second]);
  const textTools = listing.modules.find((item) => item.id === "text-tools");
  assert.equal(listing.inventoryComplete, false);
  assert.deepEqual(listing.unreachableNodes, ["offline-node"]);
  assert.deepEqual(textTools.installedNodes, ["test-node"]);
  assert.deepEqual(textTools.installedVersions, { "test-node": TEXT_TOOLS_VERSION });
  assert.equal(textTools.nodes[0].installed, true);
  assert.equal(textTools.nodes[0].installedVersion, TEXT_TOOLS_VERSION);
  assert.equal(textTools.nodes[0].updateAvailable, false);
  assert.equal(textTools.nodes[1].installed, undefined);
});

test("accepts optional artifact access without changing existing manifests", () => {
  const manifest = textToolsPackage().manifest;
  const { artifactAccess: _artifactAccess, ...withoutArtifactAccess } = manifest;
  assert.equal(parseModuleManifest(withoutArtifactAccess).artifactAccess, undefined);
  const parsed = parseModuleManifest({
    ...withoutArtifactAccess,
    artifactAccess: { read: true, write: true },
  });
  assert.deepEqual(parsed.artifactAccess, { read: true, write: true });
  assert.throws(
    () => parseModuleManifest({ ...withoutArtifactAccess, artifactAccess: { read: false, write: false } }),
    /must enable read or write access/,
  );
});

function pythonComputePackage() {
  return loadModuleCatalog(path.join(root, "modules")).modules.find((item) => item.manifest.id === "python-compute");
}

/** A pool that reports python-compute installed on every node and records nothing else. */
function pythonComputePool(nodes) {
  const version = pythonComputePackage().manifest.version;
  const receipt = {
    schemaVersion: 1,
    moduleId: "python-compute",
    version,
    installedAt: "2026-09-26T00:00:00.000Z",
    installDirectory: `/opt/vantamcpd/modules/python-compute/${version}`,
    currentLink: "/opt/vantamcpd/modules/python-compute/current",
    entrypoint: ["python3", "server.py"],
    files: [],
    runtime: { mode: "service", systemdUnit: "python-compute.service" },
  };
  const reply = (target, stdout = "") => ({ node: target.name, host: target.host, ok: true, code: 0, stdout, stderr: "", durationMs: 1, truncated: false, timedOut: false });
  const line = `python-compute|${Buffer.from(JSON.stringify(receipt)).toString("base64")}\n`;
  return {
    exec: async (target, command) => reply(target, command.startsWith("cat ") ? JSON.stringify(receipt) : ""),
    execMany: async (targets) => targets.map((target) => reply(target, line)),
    openProcess: async () => { throw new Error("a background call must not open an interactive session"); },
    nodes,
  };
}

function recordingJobs(active = []) {
  const submitted = [];
  return {
    submitted,
    submit: async (targetNode, input) => {
      submitted.push({ targetNode, input });
      return { jobId: "12345678-1234-4234-8234-123456789abc", status: "queued" };
    },
    list: async () => ({ jobs: active, unreachableNodes: [], invalidStates: [] }),
  };
}

test("background module calls submit a durable job as the SSH user without opening an MCP session", async () => {
  const target = node({});
  const jobs = recordingJobs();
  const manager = new ModuleManager({ maxConcurrency: 1, nodes: [target] }, pythonComputePool([target]), path.join(root, "modules"), jobs);
  const manifest = pythonComputePackage().manifest;

  const result = await manager.callTool("python-compute", target, "python_run", { code: "sum(range(10))" }, "background");
  assert.equal(result.execution, "background");
  assert.equal(result.jobId, "12345678-1234-4234-8234-123456789abc");
  assert.equal(result.node, target.name);
  assert.match(result.next, /cluster_get_job/);

  const { input } = jobs.submitted[0];
  assert.equal(input.kind, "module-call");
  assert.equal(input.moduleId, "python-compute");
  assert.deepEqual(input.resourceKeys, ["module:python-compute:test-node"], "background calls and installs share one lock");
  assert.equal(input.runAsNodeUser, true);
  assert.equal(input.rerunOnRestart, false, "submitted code must never run twice after a runner restart");
  assert.equal(input.minFreeMemoryMb, manifest.background.minFreeMemoryMb);
  assert.equal(input.maxResultBytes, manifest.limits.maxOutputBytes);
  assert.equal(input.cwd, `/opt/vantamcpd/modules/python-compute/${manifest.version}`);
  assert.match(input.command.join(" "), /\/opt\/vantamcpd\/job-runner\/2\/module-call\.py$/);
  assert.ok(input.timeoutMs > manifest.background.maxTimeoutMs);
  const request = JSON.parse(input.input);
  assert.deepEqual(request.entrypoint, ["python3", "server.py"]);
  assert.equal(request.toolName, "python_run");
  assert.deepEqual(request.arguments, { code: "sum(range(10))" });
  assert.equal(request.callMs, manifest.background.maxTimeoutMs);
});

test("execution policy rejects undeclared background calls and immediate calls to background-only tools", async () => {
  const target = node({});
  const jobs = recordingJobs();
  const manager = new ModuleManager({ maxConcurrency: 1, nodes: [target] }, pythonComputePool([target]), path.join(root, "modules"), jobs);
  await assert.rejects(
    manager.callTool("python-compute", target, "python_env", {}, "background"),
    /python_env does not support background execution\. Background-capable tools: python_run\./,
  );
  await assert.rejects(
    manager.callTool("text-tools", target, "regex_extract", {}, "background"),
    /text-tools declares no background-capable tools/,
  );
  manager.get("python-compute").manifest.background.tools.python_run = "required";
  await assert.rejects(
    manager.callTool("python-compute", target, "python_run", { code: "1" }),
    /runs only in the background; call it again with execution: "background"/,
  );
  assert.equal(jobs.submitted.length, 0);
});

test("background routing skips replicas already busy with a durable job for the module", async () => {
  const busy = node({});
  const free = { ...node({}), name: "free-node", host: "127.0.0.2" };
  const activeJob = { jobId: "22345678-1234-4234-8234-123456789abc", kind: "module-call", status: "running", targetNode: busy.name, moduleId: "python-compute", resourceKeys: ["module:python-compute:test-node"] };
  const jobs = recordingJobs([activeJob]);
  const manager = new ModuleManager({ maxConcurrency: 1, nodes: [busy, free] }, pythonComputePool([busy, free]), path.join(root, "modules"), jobs);
  for (let call = 0; call < 3; call += 1) {
    const result = await manager.callTool("python-compute", undefined, "python_run", { code: "1" }, "background");
    assert.equal(result.node, "free-node");
  }

  const saturated = recordingJobs([activeJob, { ...activeJob, jobId: "32345678-1234-4234-8234-123456789abc", targetNode: free.name }]);
  const blocked = new ModuleManager({ maxConcurrency: 1, nodes: [busy, free] }, pythonComputePool([busy, free]), path.join(root, "modules"), saturated);
  await assert.rejects(
    blocked.callTool("python-compute", undefined, "python_run", { code: "1" }, "background"),
    /Every installation of python-compute is busy with a durable job/,
  );
});

test("install refuses a node while a background call for the same module is running there", async () => {
  const target = node({ cpu: { cores: 4, packageArch: "amd64" }, memory: { totalMb: 4096 }, os: { id: "debian", version: "13" }, accelerators: [] });
  const activeJob = { jobId: "22345678-1234-4234-8234-123456789abc", kind: "module-call", status: "running", targetNode: target.name, moduleId: "python-compute", resourceKeys: ["module:python-compute:test-node"] };
  const jobs = recordingJobs([activeJob]);
  const manager = new ModuleManager({ maxConcurrency: 1, nodes: [target] }, pythonComputePool([target]), path.join(root, "modules"), jobs);
  const [result] = await manager.install("python-compute", [target]);
  assert.equal(result.ok, false);
  assert.match(result.error, /busy with module-call job 22345678-1234-4234-8234-123456789abc \(running\)/);
  assert.equal(jobs.submitted.length, 0);
});

test("background call declarations require schema v2 and at least one tool", () => {
  const manifest = textToolsPackage().manifest;
  const background = { tools: { regex_extract: "optional" }, maxTimeoutMs: 600_000 };
  assert.throws(() => parseModuleManifest({ ...manifest, background }), /background: requires schemaVersion 2/);
  const v2 = pythonComputePackage().manifest;
  assert.throws(() => parseModuleManifest({ ...v2, background: { ...background, tools: {} } }), /must declare at least one tool/);
  assert.throws(() => parseModuleManifest({ ...v2, background: { ...background, tools: { x: "always" } } }), /Invalid enum value/);
});

test("artifact-dependent installs prepare the NFS client before staging and stop on mount failure", async () => {
  const target = node({});
  const storageNode = {
    ...node({}), name: "storage", host: "192.168.42.4",
    storage: { mountpoint: "/mnt/ssd", nfs: { enabled: true } },
  };
  const commands = [];
  let mountFails = false;
  let installed = 0;
  const pool = {
    exec: async (_node, command, options) => {
      commands.push({ command, options });
      return {
        node: target.name, host: target.host, ok: !mountFails, code: mountFails ? 1 : 0,
        stdout: "", stderr: mountFails ? "NFS unavailable" : "", durationMs: 1, truncated: false, timedOut: false,
      };
    },
  };
  const manager = new ModuleManager({ maxConcurrency: 1, nodes: [target, storageNode], artifacts: { enabled: true, storageNode: "storage" } }, pool, path.join(root, "modules"));
  manager.check = async () => [{ reachable: true, compatibility: { status: "compatible", reasons: [], unknown: [] }, missingCommands: [] }];
  manager.installOnNode = async () => { installed += 1; return { node: target.name, ok: true, moduleId: "document-ocr", version: "0.1.0" }; };

  const [result] = await manager.install("document-ocr", [target]);
  assert.equal(result.ok, true);
  assert.equal(installed, 1);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].options.sudo, true);
  assert.match(commands[0].command, /dpkg -s nfs-common/);
  assert.match(commands[0].command, /192\.168\.42\.4:\/mnt\/ssd/);
  assert.match(commands[0].command, /Refusing to replace an existing fstab entry/);
  assert.match(commands[0].command, /x-systemd\.automount/);
  assert.ok(commands[0].command.includes("printf '%s\\n'"));
  assert.match(commands[0].command, /\[ "\$source" = "\$remote" \]/);

  mountFails = true;
  const [failed] = await manager.install("document-ocr", [target]);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /artifact NFS mount failed: NFS unavailable/);
  assert.equal(installed, 1);

  manager.get("document-ocr").manifest.artifactAccess = undefined;
  await manager.install("document-ocr", [target]);
  assert.equal(commands.length, 2, "modules without artifactAccess must not mount NFS");
  assert.equal(installed, 2);
});

test("module tool sessions reuse one client and discovery for all transfer chunks", async () => {
  const target = node({});
  const manager = new ModuleManager({ maxConcurrency: 1, nodes: [target] }, {}, path.join(root, "modules"));
  let connections = 0;
  let discoveries = 0;
  let calls = 0;
  manager.withClient = async (_module, selected, operation) => {
    connections++;
    assert.equal(selected, target);
    return operation({
      listTools: async () => { discoveries++; return { tools: [{ name: "artifact_upload" }] }; },
      callTool: async () => { calls++; return { content: [{ type: "text", text: '{"ok":true}' }] }; },
    }, 1000);
  };
  const result = await manager.withToolSession("artifact-storage", target, ["artifact_upload"], async (call) => {
    for (let index = 0; index < 8; index++) assert.equal((await call("artifact_upload", { operation: "append" })).ok, true);
    await assert.rejects(call("artifact_delete", {}), /not approved/);
    return "complete";
  });
  assert.equal(result, "complete");
  assert.equal(connections, 1);
  assert.equal(discoveries, 1);
  assert.equal(calls, 8);
});

test("NFS client script respects an explicit manual mountpoint", () => {
  const script = nfsClientMountScript({ ...node({}), host: "192.168.42.4" }, "/mnt/other");
  assert.match(script, /192\.168\.42\.4:\/mnt\/other/);
  assert.match(script, /mountpoint='\/mnt\/other'/);
});

test("artifact-storage installation returns advisory source failures without blocking installation", async () => {
  const target = node({});
  const checks = [];
  const diagnostic = { sourceId: "images", ok: false, message: "TCP_UNREACHABLE", guidance: ["Allow scoped TCP 445 on the share server."] };
  const manager = new ModuleManager({ maxConcurrency: 1, nodes: [target], sources: [{ id: "images", enabled: true }, { id: "disabled", enabled: false }] },
    {}, path.join(root, "modules"), undefined, { check: async (id) => { checks.push(id); return diagnostic; } });
  manager.assertInstallPlacement = async () => {};
  manager.installAptDependencies = async () => ({ ok: true });
  manager.check = async () => [{ reachable: true, compatibility: { status: "compatible", reasons: [], unknown: [] }, missingCommands: [] }];
  let installations = 0;
  manager.installOnNode = async () => { installations++; return { node: target.name, ok: true, moduleId: "artifact-storage", version: "0.1.0" }; };
  const [result] = await manager.install("artifact-storage", [target]);
  assert.equal(result.ok, true);
  assert.equal(installations, 1);
  assert.deepEqual(checks, ["images"]);
  assert.deepEqual(result.sourceChecks, [diagnostic]);
  await manager.install("text-tools", [target]);
  assert.deepEqual(checks, ["images"], "unrelated module installs should not probe SMB");
});