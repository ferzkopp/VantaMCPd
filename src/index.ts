#!/usr/bin/env node
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AuditLog } from "./audit.js";
import { loadConfig, loadEnvFile } from "./config.js";
import { GPU_JOB_KIND } from "./gpu.js";
import { discoverMissingHardware, refreshHardware } from "./hardware.js";
import { loadHttpSettings, startHttpServer } from "./http.js";
import { JobManager } from "./jobs/manager.js";
import { JobRegistry } from "./jobs/registry.js";
import { createMcpServer } from "./mcp.js";
import { ModuleManager } from "./modules/manager.js";
import { SourceClient } from "./sources.js";
import { SshPool } from "./ssh.js";
import type { ToolContext } from "./tools/context.js";
import { startWebServer } from "./web.js";

async function main(): Promise<void> {
  loadEnvFile(process.env.VANTA_ENV_FILE ?? ".env");

  const httpSettings = loadHttpSettings();
  const config = loadConfig();
  const audit = config.monitoring.enabled
    ? new AuditLog({
        logDir: config.monitoring.logDir,
        maxEvents: config.monitoring.maxEvents,
        maxLogMb: config.monitoring.maxLogMb,
        logOutput: config.monitoring.logOutput,
      })
    : undefined;
  const pool = new SshPool(config, audit);
  const jobRegistry = new JobRegistry();
  jobRegistry.register("module-install");
  jobRegistry.register("module-call");
  jobRegistry.register("apt");
  jobRegistry.register(GPU_JOB_KIND);
  const jobs = new JobManager(config, pool, jobRegistry);
  const modules = new ModuleManager(config, pool, undefined, jobs);
  // A job-backed install writes its receipt long after the tool call returns, so cached module state
  // is only correct once the job settles.
  jobs.onJobSettled((job) => {
    if (job.kind === "module-install") modules.notifyInventoryChanged();
    // A promoted node only becomes a GPU target once the accelerator is in the inventory.
    if (job.kind === GPU_JOB_KIND && job.status === "succeeded") {
      const node = config.nodes.find((candidate) => candidate.name === job.targetNode);
      if (node) {
        void refreshHardware(config, pool, [node], { save: true }).catch((err: Error) => {
          process.stderr.write(`hardware refresh after GPU promotion failed: ${err.message}\n`);
        });
      }
    }
  });
  const sources = new SourceClient(config);
  const ctx: ToolContext = { config, pool, jobs, modules, sources };
  const web = audit && config.monitoring.web ? startWebServer(config, audit, modules, jobs) : undefined;
  if (web) {
    await new Promise<void>((resolve) => {
      web.once("listening", () => {
        const localUrl = `http://127.0.0.1:${config.monitoring.port}`;
        ctx.monitor = { url: config.monitoring.publicUrl ?? localUrl, localUrl, logDir: config.monitoring.logDir };
        resolve();
      });
      web.once("error", () => resolve());
    });
    web.once("close", () => { delete ctx.monitor; });
  }

  let http: Awaited<ReturnType<typeof startHttpServer>> | undefined;
  let stdio: McpServer | undefined;
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await http?.close();
    await stdio?.close();
    const closed = new Promise<void>((resolve) => web ? web.close(() => resolve()) : resolve());
    web?.closeAllConnections();
    await closed;
    jobs.dispose();
    pool.disposeAll();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  if (httpSettings) {
    http = await startHttpServer(httpSettings, () => createMcpServer(ctx), config.monitoring.trustedOrigins);
  } else {
    stdio = createMcpServer(ctx);
    await stdio.connect(new StdioServerTransport());
  }
  // stdout is the MCP transport - diagnostics must go to stderr only.
  process.stderr.write(`vantamcpd ready${http ? ` (${http.url})` : ""}: ${config.nodes.length} node(s) from ${config.configPath}\n`);
  void sources.refresh().catch(() => process.stderr.write("SMB export access check failed; export remains unavailable.\n"));

  // Complete discovery and module reconciliation without delaying MCP availability.
  void (async () => {
    try {
      await jobs.reconcile();
      jobs.start();
    } catch (err) {
      process.stderr.write(`job reconciliation failed: ${(err as Error).message}\n`);
    }
    if (config.autoDiscoverHardware) await discoverMissingHardware(config, pool);
    if (!config.autoUpdateModules) return;
    try {
      const updates = await modules.updateOutdatedModules();
      for (const update of updates) {
        // A job-backed module reports "provisioning", not "updated": the durable job owns the rest.
        const detail = update.updated
          ? `updated ${update.fromVersion} -> ${update.toVersion}` +
            (update.oldVersionRemoved ? "" : `; ${update.error ?? "old version was not removed"}`)
          : update.provisioning
            ? `update ${update.fromVersion} -> ${update.toVersion} provisioning in job ${update.jobId}`
            : `update ${update.fromVersion} -> ${update.toVersion} failed: ${update.error ?? "unknown error"}`;
        process.stderr.write(`module discovery: ${update.moduleId} on ${update.node}: ${detail}\n`);
      }
    } catch (err) {
      process.stderr.write(`module discovery failed: ${(err as Error).message}\n`);
    }
  })();
}

main().catch((err: unknown) => {
  process.stderr.write(`vantamcpd failed to start: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
