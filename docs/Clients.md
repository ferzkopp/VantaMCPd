# MCP Client Integration

## Launch Contract

VantaMCPd defaults to a local stdio MCP server. Stdio clients use this process definition:

```text
command: node
args:    ["<absolute-repo-path>/dist/index.js"]
env:
  VANTA_CONFIG: <absolute-repo-path>/cluster.config.local.json
  VANTA_ENV_FILE: <absolute-repo-path>/.env
```

Use absolute paths unless the client explicitly supports a stable workspace variable. `VANTA_ENV_FILE`
is optional. Keep secrets in that untracked file or in the launching process environment, not in a
committed client configuration.

The client owns the stdio process lifecycle. Start or restart the server through the client after a
build or inventory change. Do not point a client at `http://127.0.0.1:7420`; that address is the human
monitoring dashboard, not an MCP transport endpoint.

## Remote HTTP Behind An Authenticating Reverse Proxy

HTTP is opt-in. Run one long-lived daemon as the normal account that owns the cluster SSH key:

```bash
VANTA_CONFIG=/srv/vanta-config/cluster.config.json \
VANTA_HTTP=127.0.0.1:8092 \
VANTA_HTTP_TOKEN_FILE=/srv/vanta-config/http-token \
/usr/bin/node /srv/VantaMCPd/dist/index.js
```

The token file must already exist, contain a nonempty bearer token, and have mode `0600` or stricter
with no group/other access. It is read once and trimmed at startup; restart the daemon after rotation.
Both variables may also be supplied through `.env` or `VANTA_ENV_FILE`. Without `VANTA_HTTP`, stdio
behavior is unchanged. Only `127.0.0.1`, `localhost` (bound as `127.0.0.1`), and `::1` are accepted.
Use `[::1]:8092` for the bracketed IPv6 form. Do not bind a public interface.

The gateway must enforce **both a Tailscale-only IP allowlist and forwardAuth** in front of both routes:

| Gateway Route | Loopback Upstream | Required Rewrite |
| --- | --- | --- |
| `/mcp` | `http://127.0.0.1:8092/mcp` | Preserve path and `Authorization`; `passHostHeader: false` |
| `/vanta/` | `http://127.0.0.1:7420/` | Strip `/vanta`; `passHostHeader: false` |

Preserve `Origin`, `Mcp-Session-Id`, `Mcp-Protocol-Version` and SSE responses. Disable buffering for
event streams. Redirect `/vanta` to `/vanta/` at the proxy so relative resources resolve correctly.
Vanta does not configure Traefik, Tailscale, TLS or forwardAuth. The MCP token must match the key the
proxy passes upstream; the daemon validates it independently on every MCP request. It does not trust
forwarded Host/IP headers. If several gateway keys are allowed, they must be mapped deliberately to
the single daemon token or the daemon will reject them.

Configure the inventory for the public dashboard location:

```json
{
  "monitoring": {
    "port": 7420,
    "trustedOrigins": ["http://gateway.example-tailnet.ts.net:8000"],
    "publicUrl": "http://gateway.example-tailnet.ts.net:8000/vanta/"
  }
}
```

The dashboard still has no application-level login. ForwardAuth must support a browser authentication
session for navigation, assets, fetch and EventSource, for example a secure session cookie; native
EventSource cannot attach an arbitrary bearer header. No token is embedded in the dashboard. The
example HTTP gateway URL is intended only for the encrypted tailnet path; use HTTPS where available.
See [Origin behavior](Reference.md#proxy-origins) for browser observations and exact-origin validation.

For VS Code, configure the remote endpoint instead of launching a stdio process:

The shipped [.vscode/mcp.json](../.vscode/mcp.json) includes a `vanta-http` entry that prompts
for the gateway hostname and a masked key. Start that entry for HTTP, or `vanta-local` for stdio, not both
against the same dashboard port. The equivalent standalone HTTP configuration is:

```json
{
  "servers": {
    "vanta-http": {
      "type": "http",
      "url": "http://<host>.<tailnet>.ts.net:8000/mcp",
      "headers": {
        "Authorization": "Bearer ${input:vanta-key}"
      }
    }
  },
  "inputs": [
    {
      "id": "vanta-key",
      "type": "promptString",
      "description": "Vanta gateway key",
      "password": true
    }
  ]
}
```

**One daemon serves all clients.** Each HTTP session gets its own MCP server and tool registrations,
but shares the SSH pool, jobs, modules, source capabilities and audit log. Reconnect and initialize a
new session after a daemon restart or idle expiry. There are at most 16 sessions, a 4 MiB POST body
limit and a 30-minute session idle timeout (checked every minute). GET streams alone do not renew a
session; clients should send MCP requests or pings. DELETE ends a session. SIGINT/SIGTERM closes the
transports and listeners before disposing jobs and SSH connections.

Do not also start stdio instances that bind the daemon's dashboard port. Stop the local VS Code stdio
server when switching to this configuration. All clients have the same authority: the bearer token
grants the same power as the SSH key, normally root on every node. It is not a read-only API key or a
per-user isolation boundary. See [Linux daemon hardening](Reference.md#linux-daemon-hardening) for a
systemd launch example and the complete host write-path contract.

## VS Code And Copilot

The repository ships [.vscode/mcp.json](../.vscode/mcp.json):

```json
{
  "servers": {
    "vanta-local": {
      "type": "stdio",
      "command": "node",
      "args": ["${workspaceFolder}/dist/index.js"],
      "env": {
        "VANTA_CONFIG": "${workspaceFolder}/cluster.config.local.json",
        "VANTA_ENV_FILE": "${workspaceFolder}/.env"
      }
    }
  }
}
```

Run **MCP: List Servers**, select `vanta-local`, then choose **Start** or **Restart**. The configuration works
when VS Code itself runs on Windows or Linux. If VS Code is attached to a remote environment, place the
configuration where VS Code launches the server on the Vanta host and ensure that environment can reach
the managed nodes.

## Claude Code

From the repository root, add a project-local stdio server. Replace the example paths with absolute
paths on the Vanta host:

```bash
claude mcp add \
  --scope local \
  --env VANTA_CONFIG=/srv/VantaMCPd/cluster.config.local.json \
  --env VANTA_ENV_FILE=/srv/VantaMCPd/.env \
  --transport stdio vanta -- node /srv/VantaMCPd/dist/index.js
```

Verify it with:

```bash
claude mcp get vanta
claude mcp list
```

Inside Claude Code, `/mcp` shows connection status and available tools. Use `--scope project` instead of
`--scope local` only when every user has a shared installation path or the resulting `.mcp.json` uses
environment-variable expansion for machine-specific absolute paths.

## Hermes Agent

Hermes reads local stdio servers from `~/.hermes/config.yaml`. Add:

```yaml
mcp_servers:
  vanta:
    command: "node"
    args:
      - "/srv/VantaMCPd/dist/index.js"
    env:
      VANTA_CONFIG: "/srv/VantaMCPd/cluster.config.local.json"
      VANTA_ENV_FILE: "/srv/VantaMCPd/.env"
    enabled: true
    supports_parallel_tool_calls: true
```

Current Hermes releases can also add and probe the server from the CLI:

```bash
hermes mcp add vanta \
  --command node \
  --env VANTA_CONFIG=/srv/VantaMCPd/cluster.config.local.json VANTA_ENV_FILE=/srv/VantaMCPd/.env \
  --args /srv/VantaMCPd/dist/index.js
hermes mcp test vanta
```

`--args` consumes the remaining arguments, so keep it last. Start a new Hermes session after changing
the configuration.

## OpenClaw

Register the local stdio process with OpenClaw’s MCP client registry:

```bash
openclaw mcp add vanta \
  --command node \
  --arg /srv/VantaMCPd/dist/index.js \
  --cwd /srv/VantaMCPd \
  --env VANTA_CONFIG=/srv/VantaMCPd/cluster.config.local.json \
  --env VANTA_ENV_FILE=/srv/VantaMCPd/.env
```

Then perform a live probe rather than relying only on saved configuration:

```bash
openclaw mcp doctor vanta --probe
```

OpenClaw can also store the equivalent object under `mcp.servers.vanta`:

```json
{
  "command": "node",
  "args": ["/srv/VantaMCPd/dist/index.js"],
  "cwd": "/srv/VantaMCPd",
  "env": {
    "VANTA_CONFIG": "/srv/VantaMCPd/cluster.config.local.json",
    "VANTA_ENV_FILE": "/srv/VantaMCPd/.env"
  }
}
```

## Other MCP Clients

For any client that supports local stdio MCP servers, translate the launch contract into its
`command`, `args`, and `env` fields. The process must run on a host that can:

- read the inventory and SSH private key;
- reach every managed node over TCP port 22;
- bind the dashboard to `127.0.0.1` on its configured monitoring port.

Clients that support remote Streamable HTTP can use the authenticated gateway endpoint above. The
dashboard is never an MCP transport endpoint.

## First Request And Approval

After the client reports that `vanta` is connected, begin with:

> List the configured cluster nodes and their recorded hardware.

Then try a read-only status request:

> Check the status of all cluster nodes.

VantaMCPd marks destructive operations, module installation, retained-data purge, and job cancellation
with explicit `confirm` parameters, but the client decides how and when to present its own tool-approval
UI. Review the target list, job ID, and proposed action before approving a modifying call.

## Multiple Clients

Stdio clients each launch their own VantaMCPd process, SSH connection pool, in-memory event window, and
dashboard. Module receipts live on the managed nodes and daily audit files live on the Vanta host, so
those are shared. Only one process can bind the default dashboard port `7420`. Prefer one active client
at a time. If simultaneous clients are required, give each inventory a different `monitoring.port` or
disable web monitoring for all but one process.

For simultaneous clients, prefer the single HTTP daemon described above. It avoids independent SSH
pools and dashboard port conflicts; HTTP sessions do not start extra daemon-wide background work.
