import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { withToolParameters } from "./audit.js";
import { serverInstructions } from "./instructions.js";
import { capabilitySummary } from "./modules/catalog.js";
import type { ToolContext, ToolServer } from "./tools/context.js";
import { registerExecTools } from "./tools/exec.js";
import { registerFileTools } from "./tools/files.js";
import { registerGpuTools } from "./tools/gpu.js";
import { registerLogTools } from "./tools/logs.js";
import { registerJobTools } from "./tools/jobs.js";
import { registerModuleTools } from "./tools/modules.js";
import { registerPackageTools } from "./tools/packages.js";
import { registerServiceTools } from "./tools/services.js";
import { registerStorageTools } from "./tools/storage.js";
import { registerSourceTools } from "./tools/sources.js";
import { registerSwapTools } from "./tools/swap.js";
import { registerSystemTools } from "./tools/system.js";

export function createMcpServer(ctx: ToolContext): McpServer {
  const server = new McpServer(
    { name: "vantamcpd", version: "0.1.0" },
    { instructions: serverInstructions(capabilitySummary(ctx.modules.catalog), ctx.monitor?.url) },
  );
  type Register = ToolServer["registerTool"];
  const registerTool = ((name: string, config: never, handler: (...args: unknown[]) => unknown) =>
    server.registerTool(name, config,
      ((...args: unknown[]) => withToolParameters(name, args[0], () => handler(...args))) as never,
    )) as Register;
  const tools: ToolServer = { registerTool };
  registerSystemTools(tools, ctx);
  registerExecTools(tools, ctx);
  registerLogTools(tools, ctx);
  registerPackageTools(tools, ctx);
  registerServiceTools(tools, ctx);
  registerFileTools(tools, ctx);
  registerStorageTools(tools, ctx);
  registerSwapTools(tools, ctx);
  registerGpuTools(tools, ctx);
  registerJobTools(tools, ctx);
  registerModuleTools(tools, ctx);
  const sourceTools = registerSourceTools(tools, ctx);
  server.server.onclose = () => sourceTools.dispose();
  return server;
}