# VantaMCPd reference

Detailed reference for the data model, storage and swap workflows, the security model and the
configuration file. For installation and day-to-day use, start at [README.md](../README.md).

| Section | What it covers |
| --- | --- |
| [Hardware inventory](#hardware-inventory) | What the daemon records about each node, and how disk roles are decided |
| [Swap](#swap) | `cluster_swap` actions and their guard rails |
| [Attached storage](#attached-storage) | Formatting the external disk and sharing it over NFS |
| [GPU nodes](#gpu-nodes) | Promoting an enrolled node to CUDA workloads |
| [Operational tools](#operational-tools) | Parameters and examples for packages, services, logs, files, commands and power |
| [Monitoring](#monitoring) | The audit log, the dashboard and its HTTP API |
| [Security model](#security-model) | Auth, injection defences, the destructive-command guard |
| [Shared artifact protocol](#shared-artifact-protocol) | Python API for trusted module brokers that consume or publish artifacts |
| [Configuration reference](#configuration-reference) | Every key in the inventory file |
| [Troubleshooting](#troubleshooting) | Symptom → fix |
| [MCP clients](Clients.md) | Host/client model and setup for VS Code, Claude Code, Hermes, OpenClaw, and generic clients |

---

## Hardware inventory

Each node carries a `hardware` block that the daemon fills in itself — you never write it by hand:

| Group | Fields |
| --- | --- |
| `cpu` | `model`, `soc`, `arch` (`uname -m`), `packageArch` (`dpkg --print-architecture`), `cores`, `maxMhz` |
| `memory` | `totalMb`, `swapTotalMb`, `swapDevices[]`, `swapPotentialMb`, `swapPersistent` |
| `disks[]` | `name`, `sizeGb`, `model`, `rotational`, `removable`, `role`, `roleSource`, `partitions[]` |
| `filesystems[]` | `mountpoint`, `device`, `fsType`, `sizeGb` |
| `os` | `name`, `id`, `version`, `kernel`, `armbian`, `board`, `boardModel` |
| — | `machineId`, `discoveredAt` |

Only stable facts live here. Anything volatile — free memory, disk usage, temperature, load — stays in
`cluster_status`.

### Disk roles

Every whole disk is classified so later work knows what it may touch:

| Role | How it is detected |
| --- | --- |
| `system` | Hosts `/` (or is the parent of the root device) |
| `swap` | Has a partition with a `swap` filesystem |
| `storage` | Matches the node's `storage.device`, or has a partition mounted at `storage.mountpoint` |
| `data` | Has filesystems but matches none of the above — needs a human decision |
| `unassigned` | No filesystems at all |

Detection is authoritative for `system` and `swap`. For anything that lands on `data` or `unassigned`,
`npm run discover -- --assign` prompts per disk and stores your answer in a node-level `diskRoles` map.
The Windows bootstrap helper runs this path automatically:

```jsonc
{ "name": "storage-a", "diskRoles": { "sdc": "storage" } }
```

`diskRoles` is yours, not the daemon's: it overrides detection and is never overwritten by a refresh.
Disks resolved that way are reported with `"roleSource": "configured"`.

### Swap facts

`memory.swapDevices[]` lists every entry in `/proc/swaps` with its size, priority and — importantly —
whether an `/etc/fstab` entry exists for it. `swapPersistent: false` means some active swap is a one-off
`swapon` that disappears on the next reboot; fix it with `cluster_swap { action: "persist" }`.
`swapPotentialMb` is what the node would have if every swap-formatted partition were enabled.

### When it is populated

1. During Windows helper enrollment, right after key-based login works for a node (skipped with `-Verify`).
  Linux hosts can run `npm run discover -- --assign` after enrollment.
2. The daemon on startup, for any node that has no `hardware` block yet — in the background, so start-up
   is not delayed. Disable with `"autoDiscoverHardware": false` in `defaults`.
3. On demand: `cluster_hardware { refresh: true }`, or `npm run discover` (optionally
  `npm run discover -- --assign storage-a`).

Refreshing rewrites the block in the inventory file, preserving every other key. Re-run it after adding
a disk, resizing the SD card or upgrading the OS.

---

## Swap

On low-memory nodes, swap on an external USB device may be worthwhile. SD-card swap is slow and wears
the card, so a dedicated device is preferable when the hardware supports one.

```text
cluster_swap { action: "status" }                                         # safe, read-only
cluster_swap { action: "persist" }                                        # fstab entries for active swap
cluster_swap { action: "create", targets: ["storage-a"], device: "/dev/sdb",
               confirmDevice: "/dev/sdb" }                                # WIPES THE WHOLE DISK
cluster_swap { action: "enable", targets: ["storage-a"], device: "/dev/sdb1",
               confirmDevice: "/dev/sdb1" }                               # wipes that partition only
cluster_swap { action: "disable", device: "/dev/sdb1", removeFstab: true }
```

Guard rails:

- `create` and `enable` refuse unless `confirmDevice` exactly equals `device`, and only ever act on one
  node per call.
- The disk carrying `/` is resolved on the node and rejected, as is anything under `/dev/mmcblk*`.
- A disk that is (part of) the node's configured `storage.device` is rejected.
- Disks with a mounted partition are rejected.
- fstab entries use `sw,nofail`, so a missing USB stick can never block boot. `/etc/fstab` is backed up
  before every modification.
- `create` uses `sfdisk` when present and falls back to `parted` — Debian 12 ships `sfdisk`/`fdisk` in a
  separate `fdisk` package, so `parted` is the one that is actually installed by `prepare-nodes.ps1`.

---

## Attached storage

A node whose role includes `storage` carries a `storage` block describing an external disk. Recommended
sequence for a fresh disk (run each step, read the output before the next):

```text
cluster_storage { action: "inspect" }                              # confirm the device path
cluster_storage { action: "format", confirmDevice: "/dev/sda1" }   # DESTROYS DATA - only if empty
cluster_storage { action: "mount" }                                # UUID fstab entry, noatime,nofail
cluster_storage { action: "export_nfs" }                           # nfs-kernel-server + /etc/exports
cluster_storage { action: "mount_clients" }                        # other nodes mount the export
cluster_storage { action: "status" }
```

Guard rails:

- `format` refuses unless `confirmDevice` exactly equals the device path.
- Any `/dev/mmcblk*`, `/dev/ram*` or `/dev/loop*` target is rejected outright (that is the boot SD card).
- fstab uses `nofail` + `x-systemd.device-timeout=30`, so a missing SSD can never block boot.
- `/etc/fstab` and `/etc/exports` are backed up before every modification.
- NFS exports use `rw,sync,no_subtree_check` — **not** `no_root_squash`.

Once mounted, good uses for external storage on 1GB nodes: a shared `apt` cache, container/image
storage, build artefacts, logs, and a swap file (SD-card swap is slow and wears the card).

---

## GPU nodes

A node with an NVIDIA GPU is enrolled like any other node and then *promoted* with `cluster_gpu`.
Nothing in enrollment, discovery or the baseline packages differs; a node that is never promoted is
unaffected. [Node setup](NodeSetup.md#gpu-nodes-nvidia-cuda) covers the hardware and passthrough side.

| Parameter | Meaning |
| --- | --- |
| `action` | `check` (read-only readiness and status), `enable` (promote), `test` (container smoke test) |
| `targets` | `check` accepts any target set; `enable` and `test` need exactly one node |
| `driver` | `open` (default, `nvidia-open`) or `proprietary` (`cuda-drivers`) |
| `containerRuntime` | `podman` (default), `docker` (must already be installed) or `none` for a driver-only node |
| `image` | Image for `test`. Default `docker.io/library/debian:13`, validated against a strict reference pattern |
| `confirm` | Required for `enable` |

```text
cluster_gpu { action: "check", targets: ["cluster-gpu"] }                  # safe, read-only
cluster_gpu { action: "enable", targets: ["cluster-gpu"], confirm: true }  # durable job
cluster_gpu { action: "test", targets: ["cluster-gpu"] }
```

`check` resolves the probe into one state: `not-eligible` (with blockers), `ready-to-promote`,
`reboot-required`, or `enabled`. Debian 12 and 13 on `amd64` or `arm64` are supported; anything else is
a blocker, as is a missing GPU on the PCI bus or too little free root space. Secure Boot is a warning
rather than a blocker, because an enrolled MOK makes it work.

`enable` stages a root-owned script at `/var/lib/vantamcpd/gpu-setup.sh` and runs it as one durable
job per node, so it survives SSH drops and daemon restarts. It records what it installed in a receipt
at `/var/lib/vantamcpd/gpu.json` and never installs the CUDA toolkit: GPU modules carry their own CUDA
runtime in their container image.

Guard rails:

- `enable` requires an explicit single target and `confirm: true`; `["all"]` and tags that resolve to
  several nodes are rejected.
- Readiness is re-evaluated on the node before the job is submitted, so an ineligible node is refused
  before anything is installed.
- The job holds both `gpu:<node>` and `apt:<node>`, so a promotion and a background apt job can never
  run on one node at the same time.
- Every step is idempotent, so re-running `enable` is the supported way to regenerate the CDI spec
  after a driver upgrade.
- The driver package is marked manually installed, so an unrelated `apt autoremove` cannot remove the
  driver stack.
- The apt sources file is backed up before `contrib` is enabled.
- A kernel module that cannot load in place ends the job with `INCOMPLETE`: reboot with
  `cluster_power`, then promote again.
- On success the hardware inventory is refreshed automatically, so the accelerator is recorded and
  module compatibility can be evaluated against it.

---

## Operational tools

Every tool below accepts `targets` (node names, tags, omitted or `["all"]` for the whole cluster) and
`timeoutMs` (per node, milliseconds). Results are rendered per node with its host, exit status and
duration, so a partial failure is visible rather than hidden behind an aggregate.

### Packages — `cluster_packages`

| Parameter | Applies to | Meaning |
| --- | --- | --- |
| `action` | all | `update`, `upgrade`, `full_upgrade`, `install`, `reinstall`, `remove`, `purge`, `autoremove`, `clean`, `search`, `show`, `policy`, `list_installed`, `list_upgradable` |
| `packages` | `install`, `reinstall`, `remove`, `purge`, `show`, `policy` | Package names; each is validated and shell-quoted |
| `query` | `search`, `list_installed`, `list_upgradable` | Search term, or a case-insensitive filter over the listing |
| `dryRun` | install/remove/upgrade actions | Simulate with `apt-get -s` and change nothing |
| `updateFirst` | `install`, `reinstall`, `upgrade`, `full_upgrade` | Refresh the indexes first. Default true |
| `execution` | writing actions | `immediate` (default) or `background`: one durable job per node, returned as job IDs |

```text
cluster_packages { action: "list_upgradable" }                                   # read-only, no sudo
cluster_packages { action: "upgrade", dryRun: true }                             # preview first
cluster_packages { action: "install", targets: ["worker"], packages: ["htop","tmux"] }
cluster_packages { action: "upgrade", targets: ["armv7"], execution: "background" } # survives SSH drops
cluster_packages { action: "clean" }                                             # frees SD-card space
```

The read-only actions (`search`, `show`, `policy`, `list_installed`, `list_upgradable`) run without
sudo. Every writing action goes through one canonical non-interactive invocation
([src/apt.ts](../src/apt.ts)): `DEBIAN_FRONTEND=noninteractive`, `NEEDRESTART_MODE=a`,
`-o Dpkg::Use-Pty=0`, `-o DPkg::Lock::Timeout=300`, `--force-confdef`/`--force-confold`, and stdin from
`/dev/null` so a child cannot consume the transported script. Defaults are generous because these nodes
are slow: 30 minutes for an upgrade, 15 for an install.

With `execution: "background"`, a writing action runs as a durable `apt` job on each node instead of over
the SSH session, so a dropped connection cannot interrupt dpkg midway. Each job runs as root under its
own systemd unit, holds the node's `apt:<node>` lock, and defaults to a 6-hour limit (an explicit
`timeoutMs` replaces it). A node at its job limit or with less than 100 MB available memory rejects the
submission and the other nodes proceed. Follow a job with `cluster_get_job` and read apt's output with
`cluster_get_job_log`. While an `apt` job runs, an immediate writing action skips that node rather than
waiting out the dpkg lock; dry runs and read-only actions are unaffected. Dry runs cannot be backgrounded.

### Services — `cluster_services`

| Parameter | Meaning |
| --- | --- |
| `action` | `status`, `is_active`, `is_enabled`, `list`, `list_failed`, `show`, `start`, `stop`, `restart`, `reload`, `enable`, `disable`, `mask`, `unmask`, `daemon_reload`, `reset_failed` |
| `unit` | Unit name, e.g. `ssh`, `nfs-server`, `docker.service`. Required except for `list`, `list_failed`, `daemon_reload` and `reset_failed` |
| `pattern` | Glob filter for `action="list"`, e.g. `nfs*` |
| `now` | For `enable`/`disable`: also start/stop the unit immediately (`--now`) |
| `lines` | Journal lines appended to `status`. Default 20, max 200 |

```text
cluster_services { action: "list_failed" }
cluster_services { action: "status", targets: ["storage"], unit: "nfs-kernel-server" }
cluster_services { action: "disable", unit: "unattended-upgrades.timer", now: true }
```

Unit names are validated against a strict character set. The read-only actions (`status`, `is_active`,
`is_enabled`, `list`, `list_failed`, `show`) run without sudo; the rest use it.

### Logs — `cluster_logs`

| Parameter | Meaning |
| --- | --- |
| `source` | `journal` (default), `dmesg`, or `file` |
| `unit` | Restrict the journal to one unit |
| `path` | Absolute log file path; required when `source="file"` |
| `lines` | Trailing lines to return. Default 100, max 2000 |
| `since` | `journalctl --since` value, e.g. `1 hour ago`, `today`, `2026-09-12 08:00` |
| `priority` | Minimum journal priority: `emerg` … `debug` |
| `grep` | Case-insensitive regular expression filter |
| `boot` | `current` (default), `previous`, or `all` |
| `sudo` | Read as root. Default true, which is what full system logs need |

```text
cluster_logs { targets: ["worker-b"], unit: "ssh", priority: "err", lines: 50 }
cluster_logs { source: "dmesg", grep: "usb|mmc|I/O error" }
cluster_logs { source: "file", path: "/var/log/syslog", lines: 200 }
```

`since` is restricted to a safe character set and `grep` may not contain newlines, so neither can escape
into the command line.

### Files — `cluster_list_dir`, `cluster_read_file`, `cluster_write_file`, `cluster_upload`, `cluster_download`, `cluster_upload_artifact`

| Tool | Key parameters | Notes |
| --- | --- | --- |
| `cluster_list_dir` | `path`, `all`, `sudo`, `recursiveDepth` | `ls -lAh` by default; `recursiveDepth` (0-4) switches to a capped `find` |
| `cluster_read_file` | `node`, `path`, `sudo`, `maxBytes` | Single node, 1 MB cap, transported base64 so binary content is safe |
| `cluster_write_file` | `path`, `content`, `sudo`, `mode`, `owner`, `backup`, `createDirs` | Writes via a temporary file, reports the resulting sha256 alongside the expected one |
| `cluster_upload` | `localPath`, `remotePath`, `mode`, `timeoutMs` | SFTP to every target; the remote path must be writable by the SSH user |
| `cluster_download` | `node`, `remotePath`, `localPath`, `timeoutMs` | SFTP from one node to the Vanta host |
| `cluster_upload_artifact` | `localPath`, optional `target`, `name`, `mimeType`, `producer`, `retentionDays` | Streams a local file through artifact-storage and returns its immutable ID |

```text
cluster_list_dir { path: "/etc/systemd/system", recursiveDepth: 2 }
cluster_read_file { node: "storage-a", path: "/etc/exports" }
cluster_write_file { path: "/etc/sysctl.d/60-vanta.conf", content: "vm.swappiness=10\n", sudo: true, mode: "644" }
cluster_download { node: "storage-a", remotePath: "/etc/exports", localPath: "~/backup/exports" }
cluster_upload_artifact { localPath: "./sample.png", mimeType: "image/png", retentionDays: 7 }
```

Remote paths must be absolute and free of newlines. Local paths expand `~`. `cluster_write_file` keeps a
timestamped `.bak-<timestamp>` copy unless `backup: false`, and `mode`/`owner` are pattern-checked before
they reach `chmod`/`chown`. SFTP transfers are bounded by `timeoutMs` (default 10 minutes), so a stalled
network cannot hang the call. To land a file in a root-owned location, upload to `/tmp` and move it with
`cluster_run { sudo: true }`.

`cluster_upload_artifact` reads the file twice: once to compute its complete SHA-256 and once to send
bounded chunks with individual checksums. It commits only when artifact-storage verifies the declared
size and complete digest, and aborts the upload if any step fails. It does not use SFTP or expose the
artifact storage filesystem to the caller.

MCP tool arguments are JSON. A local MCP server can read a file path and a client can explicitly pass
base64 bytes, but the MCP protocol does not automatically forward a chat application's pasted image or
document to every server. If the client shows content to the model without exposing bytes or a local
path, save or attach it as a file first; this is a client integration boundary, not an artifact-storage
decoder limitation.

### Commands — `cluster_run`, `cluster_check_command`

| Parameter | Meaning |
| --- | --- |
| `command` | Bash command or multi-line script; transported base64, so quoting and pipes are safe |
| `sudo`, `cwd`, `env` | Run as root, set the working directory, add environment variables |
| `confirm` | Acknowledge a command the destructive-command guard flagged |

```text
cluster_check_command { command: "rm -rf /var/cache/foo" }   # policy dry run, touches nothing
cluster_run { command: "df -hPT", targets: ["worker"] }
cluster_run { command: "rm -rf /var/cache/foo", confirm: true }
```

`cluster_check_command` answers whether the guard considers a command destructive without running it.
See [Security model](#security-model) for the rule set.

### Power — `cluster_power`

| Parameter | Meaning |
| --- | --- |
| `action` | `reboot` or `poweroff` |
| `confirm` | Must be `true`; the schema rejects anything else |
| `delayMinutes` | 0-60. Default 0, meaning now |

```text
cluster_power { action: "reboot", targets: ["worker-b"], confirm: true }
```

`poweroff` on a headless SBC needs physical access to undo, so confirmation is part of the schema rather
than a runtime check: a call without it never reaches a node.

---

## Monitoring

Every SSH interaction is recorded at the one place they all funnel through (`SshPool.exec`), so nothing
a tool does can bypass it.

The module filter is populated from observed interactions. Module-specific operations use their module
ID, while built-in and generic operations use `core`. The **copy log path** button at the right of the
**Interactions** heading copies the current day's persisted JSONL `file://` URL without asking the
browser to navigate to a local resource.

### Module detail

The **Modules** table lists every local catalog module and uses the dashboard's cached inventory for its
installation count. Clicking an installed row connects to one reachable installation and shows the
module's live MCP server identity, advertised tools, descriptions, and input schemas.

### Durable jobs

The **Jobs** table reads the job manager's refreshed cache and shows active and recent trusted
background work: operation/module, target, status, phase, bounded progress, duration, and heartbeat
freshness. It does not run an SSH scan per browser request and deliberately has no mutation controls.
Use `cluster_cancel_job` with `confirm: true` to stop a running job.

### Node detail

Clicking a row in **Nodes** opens that node's configuration and recorded hardware — access settings,
CPU, detected GPUs with VRAM and CUDA/ROCm capability, memory and swap devices, the configured storage block, disks with their roles and partitions,
mounted filesystems and OS.

The payload behind it is built as an **allow-list**, so a field added to the inventory later cannot leak
by accident. Deliberately excluded: the node's address, `privateKeyPath` (it can contain the local host
username) and the SSH user.

Every dashboard response is then passed through an IPv4 substitution during serialization, covering the
polled endpoints and the live event stream alike. Addresses arrive from places an allow-list cannot
anticipate — NFS mount sources in `filesystems` and `networkMounts`, export CIDRs, hand-written
`description` text, recorded command text, and SSH error messages. An address belonging to a configured
node is replaced by that node's name, so `192.0.2.21:/srv/storage` reads as `storage-a:/srv/storage` and the
relationship between nodes stays visible; every other address renders as `x.x.x.x`. Dotted groups whose
parts are not valid octets, such as a quad-dotted kernel or package version, are left alone. The
substitution is presentation only: the on-disk JSONL log retains the raw host for anyone who needs it.

This makes the node-detail view safe to screenshot. The **Interactions** list retains operational detail:
commands and MCP input parameters are stored after redaction and clipping, but can still contain
non-secret data that is private to the cluster.

### What a record contains

| Field | Meaning |
| --- | --- |
| `seq`, `ts` | Monotonic id and ISO timestamp |
| `node`, `host` | Which node it went to |
| `module` | Installed module responsible for the interaction, or `core` for built-in operations |
| `tool` | The MCP tool that caused it, tracked through an `AsyncLocalStorage` context |
| `parameters` | Validated MCP input as compact JSON, redacted and clipped to 1000 chars |
| `kind` | `exec` or `sftp` |
| `command` | The command as issued, redacted and clipped to 2000 chars |
| `sudo` | Whether it ran through `sudo` |
| `ok`, `code`, `durationMs` | Outcome |
| `bytesOut`, `bytesErr` | Response sizes |
| `truncated`, `timedOut`, `error` | Failure detail |
| `preview` | Short stdout/stderr excerpt — only when `logOutput` is on |

### Redaction

Secrets normally travel on stdin rather than the command line, but a caller can still paste one into a
heredoc or an env assignment, so command text is scrubbed before it is stored or served:
`--password X`, `password:`/`secret:`/`token:`/`api_key:` assignments, `Authorization: Bearer|Basic`
headers, and inline `PRIVATE KEY` blocks. Structured MCP parameters also replace values whose key looks
like a password, secret, token, API key, authorization value or private key with `***`. This is a safety net, not a guarantee — keep
`logOutput: false` (the default) unless you need the output previews.

### Log format

One JSON object per line (JSONL), appended as each interaction completes, in
`~/.vanta/logs/vanta-<YYYY-MM-DD>.jsonl`. Lines are self-contained, so `tail -f`, `grep` and
`ConvertFrom-Json` all work without a parser.

```json
{"node":"worker-a","host":"192.0.2.11","kind":"exec","command":"install text-tools","sudo":true,"ok":true,"code":0,"durationMs":36,"bytesOut":0,"bytesErr":0,"module":"text-tools","tool":"cluster_install_module","parameters":"{\"moduleId\":\"text-tools\",\"targets\":[\"worker-a\"],\"confirm\":true}","seq":1,"ts":"2026-01-15T00:10:55.609Z"}
```

| Field | Type | Meaning |
| --- | --- | --- |
| `seq` | number | Monotonic counter, restarts at 1 with the daemon |
| `ts` | string | ISO-8601 UTC completion time |
| `node` | string | Node name from the inventory |
| `host` | string | Node address — present in the file, never sent to the dashboard |
| `kind` | string | `exec` or `sftp` |
| `module` | string | Module ID, or `core` for built-in and generic operations |
| `tool` | string? | MCP tool that caused it, via an `AsyncLocalStorage` context |
| `parameters` | string? | Validated MCP input as redacted compact JSON, clipped to 1000 chars |
| `command` | string? | The command as issued, redacted and clipped to 2000 chars |
| `sudo` | boolean | Whether it ran through `sudo` |
| `ok` | boolean | Exit code 0, not timed out, connection succeeded |
| `code` | number\|null | Exit code; `null` when the connection itself failed |
| `durationMs` | number | Round-trip time |
| `bytesOut` / `bytesErr` | number | stdout / stderr sizes |
| `truncated` | boolean? | Output hit `security.maxOutputBytes` |
| `timedOut` | boolean? | Command exceeded its timeout |
| `error` | string? | Connection or transport failure |
| `preview` | string? | Short output excerpt — only when `logOutput` is on |

Optional fields are omitted entirely rather than written as `null`, so a reader must treat absence as
"did not apply".

### Retention

The last `maxEvents` (default 5000) are held in memory for the dashboard. On disk, the directory is kept
under `maxLogMb` (default 64 MB) by deleting whole days, oldest first, at start-up and at each date
rollover. At roughly 250 bytes per event that is on the order of a quarter of a million interactions.

The file being written is never deleted, so a single extraordinarily busy day can still exceed the
budget; the daemon reports that on stderr instead of truncating your newest data.

Because it is JSONL, after-the-fact analysis needs no tooling:

```powershell
Get-Content ~\.vanta\logs\vanta-2026-09-13.jsonl | ConvertFrom-Json |
  Where-Object { -not $_.ok } | Select-Object ts, node, tool, code, command
```

### Telling the agent about it

The daemon advertises the dashboard in three places, so an MCP-capable agent can point you at it or open
it through a client-provided browser capability:

- The MCP server **instructions** carry the URL, so the agent knows about it from the first message.
- `cluster_monitor` returns the verified live URL as a clickable link. Ask an agent *"Open the Vanta
  monitoring console"* to use it; the tool reports an error instead of returning a configured-but-stale
  URL when the dashboard is not listening.
- `cluster_list_nodes` returns a `monitoring` block reporting the **live** state, not just the intent:

```jsonc
"monitoring": {
  "logging": true,
  "dashboard": "http://127.0.0.1:7420",   // absent when it is not serving
  "localDashboard": "http://127.0.0.1:7420", // remains local when dashboard uses publicUrl
  "running": true,
  "logDir": "~/.vanta/logs",
  "detail": "Live view of every SSH interaction: ..."
}
```

`running` is set from the socket's `listening` event rather than from configuration, so a dashboard that
lost a port race reports `running: false` with a `detail` explaining where to look — the agent will not
send you to a URL that is not answering.

When `monitoring.publicUrl` is set, the instructions, `cluster_monitor` and `monitoring.dashboard`
advertise that URL only after the loopback listener binds successfully. `cluster_monitor` also returns
`structuredContent.localDashboard`; `cluster_list_nodes` returns `monitoring.localDashboard`. Neither
URL is returned if the listener failed to start, and live tool responses stop advertising them when it
closes. This verifies the daemon listener, not the proxy's reachability or authentication service.

### Dashboard assets

The page is four ordinary files under `src/web/`, not strings embedded in TypeScript:

| File | Serves as |
| --- | --- |
| `index.html` | `/` |
| `style.css` | `/style.css` |
| `app.js` | `/app.js` |
| `icon.svg` | `/icon.svg` and the favicon |

They are read once at start-up from `dist/web/`, so requests do no file I/O. `npm run build` runs
`tsc` **and** `scripts/copy-assets.mjs`, which copies `src/web/` into `dist/web/` — `tsc` alone only emits
`.js`, so a bare `tsc` leaves the dashboard without its assets. It fails loudly in that case, telling you
to run the build.

Serving the script and stylesheet as separate resources is what allows the Content-Security-Policy to be
`script-src 'self'; style-src 'self'` with **no `unsafe-inline`** — inline code is refused outright.

### HTTP API

Bound to `127.0.0.1` only, with no application authentication. Keep the Host check: the proxy must
rewrite it to the upstream loopback authority. Requests with an Origin must match a loopback HTTP(S)
origin or `monitoring.trustedOrigins`; foreign origins receive 403. Only `GET` is accepted. Remote
dashboard access requires an authenticating proxy and network allowlist, not just a public URL setting.

| Endpoint | Purpose |
| --- | --- |
| `GET /` | The dashboard (single self-contained page, no external fetches) |
| `GET /api/events` | `?node=` `?status=` `?q=` `?since=` `?limit=` (default 200, max 2000) |
| `GET /api/summary` | Every configured node with activity and cached installed-module counts; addresses omitted |
| `GET /api/jobs` | Cached active and recent durable jobs; read-only and no remote scan per request |
| `GET /api/node` | `?name=` — configuration, module inventory and hardware, address-scrubbed |
| `GET /api/stream` | Server-sent events, one JSON event per frame — what drives tail-following |

### Configuration

```jsonc
"monitoring": {
  "enabled": true,      // record interactions at all
  "web": true,          // serve the dashboard
  "port": 7420,
  "trustedOrigins": [], // exact serialized http(s) origins; no path or trailing slash
  "publicUrl": "http://gateway.example-tailnet.ts.net:8000/vanta/", // optional; must end in /
  "logDir": "~/.vanta/logs",
  "maxEvents": 5000,    // in-memory window the dashboard reads
  "maxLogMb": 64,       // size budget for logDir; oldest days pruned first
  "logOutput": false    // include stdout/stderr previews - off by default
}
```

Set `"enabled": false` to turn the whole thing off, or `"web": false` to keep the file log without the
HTTP server.

### Proxy Origins

All dashboard asset, fetch and EventSource URLs are relative, including the `./time.js` import. The
same build works at `/` and behind a `/vanta/` prefix stripped by the proxy. The CSP is unchanged.
`monitoring.trustedOrigins` defaults to `[]` and applies to **both** the dashboard and MCP listener.
Entries must be exact serialized `http(s)://host[:port]` origins: lowercase canonical host/scheme,
no credentials, path, query, fragment or trailing slash; omit default ports. `monitoring.publicUrl`
is an optional HTTP(S) URL ending in `/`, without credentials, query or fragment. It does not alter
binding, grant access, or implicitly add a trusted origin.

Chromium 150 was checked through the prefix-stripping test proxy: same-origin `fetch` GETs to
`api/summary` and `EventSource` GETs to `api/stream` **did not send Origin**. Firefox is expected to do
the same under the Fetch algorithm, but live Firefox verification on this host was blocked by missing
browser shared libraries. Both downloaded browser engines could not launch locally; the Chromium
observation used the VS Code integrated browser. This is a remaining validation gap, not an observed
Firefox result.

The [Fetch standard, "append a request Origin header"](https://fetch.spec.whatwg.org/#append-a-request-origin-header)
adds Origin when response tainting is `cors` (also for WebSocket/WebTransport), or otherwise when the
method is neither GET nor HEAD. Same-origin GET response tainting is normally `basic`, even when the
request mode is `cors`, so neither rule requires Origin. Vanta therefore accepts its absence, but
checks an Origin whenever one is supplied. This is not a CORS grant: no cross-origin read access or
preflight support is added. Do not require Origin at forwardAuth for all dashboard GET requests.

Durable jobs have a separate top-level configuration block:

```jsonc
"jobs": {
  "retentionDays": 7,       // retain terminal state/logs before cleanup
  "pollIntervalMs": 10000,  // refresh remote state for MCP and dashboard views
  "cancelGraceMs": 5000,    // graceful stop window before process-group termination
  "maxLogBytes": 1000000,   // upper bound accepted by job-log reads
  "maxConcurrentPerNode": 2, // non-terminal jobs per node; further submissions are rejected, not queued
  "perNode": {              // per-node overrides of the concurrency limit
    "cluster5": { "maxConcurrent": 4 }
  }
}
```

The job kinds are `module-install`, `module-call` (a background module tool call), and `apt`. Every kind
counts toward `maxConcurrentPerNode`. A submission is also rejected when the node's `MemAvailable` is
below the job's declared requirement, so overlapping work cannot push a 1 GB board into swap. The
daemon serializes submissions per node, which keeps the limit exact when calls arrive together.

---

## Security model

- **Opt-in loopback MCP HTTP.** `VANTA_HTTP` enables a stateful Streamable HTTP endpoint at `/mcp`;
  otherwise stdio remains the default. A mandatory private token file supplies a bearer token, read
  once at startup and compared using `crypto.timingSafeEqual` over SHA-256 digests. Missing/incorrect
  bearer credentials receive `401` with `WWW-Authenticate: Bearer realm="vanta"`. Host and Origin
  checks protect the loopback listeners against rebinding and unwanted browser origins. Request
  bodies are bounded to 4 MiB and sessions to 16, expiring after 30 minutes idle.
- **Proxy access control.** Remote HTTP requires both a Tailscale-only IP allowlist and forwardAuth
  on `/mcp` and `/vanta/`. The proxy rewrites Host; only the dashboard prefix is stripped. Never
  publish the loopback ports directly. Loopback dashboard access is still trusted on the host.
- **HTTP token authority.** Possession of the token grants the same capabilities as the cluster SSH
  key, normally root on every node, as well as file access under the daemon's host identity. Sessions
  share one context and do not isolate users or implement per-tool permissions. Keep the token out
  of logs, URLs, source control and browser storage; rotate it by replacing the private file and
  restarting the daemon. Review existing dependency advisories before exposing a deployment.
- **Key-only SSH auth.** An ed25519 key dedicated to this cluster; password auth is only a fallback via
  `VANTA_SSH_PASSWORD`.
- **Host-key TOFU.** Fingerprints are pinned in `~/.vanta/known_hosts.json` on first connect; a later
  mismatch aborts the connection instead of silently trusting it.
- **No shell injection.** Every command is base64-encoded and piped into `bash -s`, so user/agent input
  never lands unquoted in a shell string. Package names, unit names, paths, devices, CIDRs and mount
  options are additionally validated against strict allow-list regexes.
- **Destructive-command guard.** `mkfs`, `wipefs`, partitioning, `rm -rf`, `dd of=/dev/*`, `shutdown`,
  `reboot`, firewall flushes, `curl … | sh`, removal of `systemd`/`openssh-server`, fork bombs and edits
  to `/etc/sudoers`, `/etc/shadow`, `/etc/fstab` all require `confirm: true`. Extend the list with
  `security.extraDenyPatterns` in your inventory.
- **Bounded output.** Responses are capped (`security.maxOutputBytes`, default 200KB) and per-node
  commands time out (default 120s).
- **No real hosts in the repo.** `cluster.config.local.json` and `cluster.config.json` are gitignored;
  only the template is committed.
- **NOPASSWD sudo trade-off.** Anyone who obtains the private key gets root on every node. Keep the key
  on an encrypted disk, never commit it, and treat this cluster as a lab environment. To tighten this,
  replace `/etc/sudoers.d/99-vanta` with a command allow-list and set `"sudo": "password"` plus
  `VANTA_SUDO_PASSWORD` in `.env`.
- **Dependency install scripts.** npm 11 records reviewed install scripts in `allowScripts`. Two entries
  are approved, pinned to the exact reviewed version:

  | Entry | Script | Why |
  | --- | --- | --- |
  | `ssh2@1.17.0` | `node install.js` | Builds `sshcrypto.node`, the native AES-GCM / ChaCha-Poly ciphers |
  | `cpu-features@0.0.10` | `node-gyp rebuild` | Detects AES-NI so ssh2 can order ciphers by what the CPU accelerates |

  Both are already trusted at runtime — `ssh2` is what holds the root SSH sessions — and both are loaded
  inside `try {} catch {}`, so a failed build degrades to pure-JS crypto rather than breaking. Because the
  entries are pinned, bumping either package makes it pending again and forces a fresh review. To refuse
  them instead (pure-JS ciphers, no build toolchain needed):

  ```powershell
  npm deny-scripts ssh2 cpu-features
  ```

Nothing secret belongs in the inventory either — it only holds hosts, users and paths.

---

## Shared artifact protocol

[`modules/artifact_protocol.py`](../modules/artifact_protocol.py) is the canonical Python client for
trusted module brokers that use the filesystem exposed by `artifact-storage`. Modules remain standalone
deployments: add the canonical file to the manifest and keep module-specific request and response shapes
in a small local adapter.

```json
{
  "artifactAccess": { "read": true, "write": true },
  "sharedFiles": ["artifact_protocol.py"]
}
```

`sharedFiles` paths are relative to the repository's top-level `modules/` directory. The catalog checks,
hashes, and stages each declared regular file beside the module-local files. The installer should require
`artifact_protocol.py` before copying the staged package. Restart the MCP server after changing a shared
file because package manifests, hashes, and bytes are cached at daemon startup.

### Filesystem contract

Protocol version 1 uses this layout under `VANTA_ARTIFACT_ROOT`:

| Path | Purpose |
| --- | --- |
| `.store.json` | Protocol marker and quota, retention, artifact-size, and free-space policy |
| `.store.lock` | Store-wide advisory mutation lock |
| `objects/<id-prefix>/<artifact-id>/content` | Immutable artifact bytes |
| `objects/<id-prefix>/<artifact-id>/metadata.json` | Committed artifact metadata and SHA-256 |
| `.uploads/` | In-progress client uploads and temporary module publications |
| `.reservations/<reservation-id>` | Quota reserved by long-running module work |

Artifact and reservation IDs are 32 lowercase hexadecimal characters. Producer IDs are 1–64 characters
from letters, digits, `.`, `_`, and `-`, beginning with a letter or digit. Output names are 1–128 portable
characters from the same set and must begin and end with a letter or digit. MIME types are 1–200
non-whitespace characters.

### Python API

All functions raise `ValueError` for protocol or validation failures. Filesystem and JSON exceptions can
also propagate, allowing the broker to return a bounded operation error instead of treating an unsafe or
unavailable store as valid.

| API | Contract |
| --- | --- |
| `marker(root)` | Read and validate `.store.json`; return its marker and `policy` object |
| `available(root)` | Return `False` instead of raising when a compatible marker cannot be read |
| `locked(root)` | Context manager for a store-wide mutation or quota decision; deployed Linux modules use `flock` |
| `object_dir(root, artifact_id)` | Validate an artifact ID and return its sharded object directory |
| `verified_source(root, artifact_id, max_bytes)` | Verify expiry, size, regular-file status, and SHA-256; return `(content_path, metadata)` |
| `copy_verified(root, artifact_id, target, max_bytes)` | Create a verified read-only copy at a new target and return metadata; remove the target on failure |
| `usage(root)` | Return `(total_reserved_bytes, bytes_by_producer)` for objects, uploads, and reservations; hold `locked()` when making a quota decision |
| `reserve(root, producer, declared_bytes)` | Atomically reserve quota and free space; return a reservation ID |
| `release(root, reservation_id)` | Remove an unused reservation; a missing reservation is harmless |
| `publish_reserved(root, reservation_id, producer, items, retention_days)` | Publish a batch against a matching reservation, consume it on success, and return metadata records |
| `publish_unreserved(root, producer, items, budget_bytes, retention_days)` | Quota-check and publish outputs produced by a short operation without a durable reservation |
| `self_test()` | Run dependency-free checks during module installation |

Publication `items` are dictionaries with `source`, `name`, and `mimeType` string fields. Each source must
be a regular non-symlink file and fit `policy.maxArtifactBytes`; the sum of actual source sizes must fit the
reservation or supplied budget. Publication copies and hashes the bytes under the store lock, detects a
source-size change during copying, writes metadata atomically, and removes the whole batch if an item
fails. A failed reserved publication leaves its reservation available for retry or explicit release.

### Broker patterns

Long-running work reserves its maximum output before entering the sandbox and always releases an unused
reservation:

```python
import artifact_protocol

reservation_id = None
try:
  reservation_id = artifact_protocol.reserve(root, "example-module", output_budget)
  run_sandboxed_work()
  artifacts = artifact_protocol.publish_reserved(
    root,
    reservation_id,
    "example-module",
    [{"source": output_path, "name": "result.csv", "mimeType": "text/csv"}],
    retention_days=7,
  )
  reservation_id = None
finally:
  artifact_protocol.release(root, reservation_id)
```

For inputs, create a private per-call directory and use `copy_verified`; bind only that directory read-only
into the sandbox. Never expose `VANTA_ARTIFACT_ROOT` to submitted code. `verified_source` is appropriate
only when the trusted broker itself streams the returned path. Module adapters remain responsible for
validating their request schema, choosing budgets, converting sandbox paths to trusted host paths, and
shaping module-specific responses.

`publish_unreserved` is suitable when a short trusted operation has already produced its output. Use
`reserve` plus `publish_reserved` when work is expensive or long-running so quota and free space are
guaranteed before computation begins.

---

## Configuration reference

`cluster.config.local.json`, modelled on [cluster.config.example.json](../cluster.config.example.json):

```jsonc
{
  "defaults": {
    "user": "configure",
    "port": 22,
    "auth": "key",                  // or "password" (+ VANTA_SSH_PASSWORD)
    "privateKeyPath": "~/.ssh/vanta_cluster_ed25519",
    "sudo": "nopasswd",             // "password" (+ VANTA_SUDO_PASSWORD) | "none"
    "connectTimeoutMs": 15000,
    "commandTimeoutMs": 120000,
    "maxConcurrency": 4,
    "strictHostKeyChecking": true,
    "autoDiscoverHardware": true, // probe + record CPU/memory/disk/OS for unknown nodes on startup
    "autoUpdateModules": true,    // upgrade outdated installed modules on startup
    "nfsNetwork": "10.0.0.0/24"   // CIDR for NFS exports when not set per-node (built-in: 192.168.0.0/16)
  },
  "security": {
    "allowArbitraryCommands": true,
    "requireConfirmForDangerous": true,
    "maxOutputBytes": 200000,
    "extraDenyPatterns": []
  },
  "monitoring": {
    "enabled": true,            // record every SSH interaction
    "web": true,                // serve the dashboard on 127.0.0.1 (loopback only, always)
    "port": 7420,
    "trustedOrigins": [],       // optional exact http(s) origins accepted by dashboard and MCP
    "publicUrl": "http://gateway.example-tailnet.ts.net:8000/vanta/", // optional; ends in /
    "logDir": "~/.vanta/logs",
    "maxEvents": 5000,
    "maxLogMb": 64,
    "logOutput": false          // stdout/stderr previews - off by default
  },
  "artifacts": {
    "enabled": true,
    "storageNode": "storage-a" // optional only when exactly one storage node exists
  },
  "modules": {
    "corpus-search": {
      "installOptions": {
        "profileIds": ["medium-arxiv-cs", "wikipedia-en-titles"],
        "categories": ["cs.AI", "cs.LG", "cs.CL"]
      }
    }
  },
  "nodes": [
    { "name": "worker-a", "host": "192.0.2.11", "role": "worker", "tags": [] },
    { "name": "gpu-a", "host": "192.0.2.31", "role": "worker+gpu" },
    { "name": "storage-a", "host": "192.0.2.21", "role": "worker+storage", "storage": { },
      "diskRoles": { "sdc": "storage" } }   // optional, overrides disk-role detection
    // a "hardware" block is added to each node automatically - see "Hardware inventory" above
  ]
}
```

Per-node keys override the defaults. `role` defaults to `worker`.

A role is one or more `+`-separated tokens: `control`, `worker` and `storage` describe what the node is
for, and `gpu` marks it as carrying accelerated workloads. At least one of the first three is required,
tokens cannot repeat, and an unknown token is rejected at load time rather than quietly becoming a tag.
Every token also becomes a tag, so `targets: ["storage"]` and `targets: ["gpu"]` select those nodes.

The role and the `storage` block must
agree: a role containing `storage` without a block, and a block on a node whose role does not include
`storage`, are both rejected at load time — the storage tools select their node by that block, so a
mismatch would silently target the wrong machine. `gpu` has no equivalent block: it is a declaration of
intent, while the card itself is proved by the recorded accelerator inventory and by
[`cluster_gpu`](#gpu-nodes).

`artifacts.enabled` lets manifests that declare artifact access receive the shared NFS artifact root.
The selected node must have a storage block with NFS enabled, and clients must mount that export at the
same mountpoint. Artifact-specific operations report the store as unavailable until `artifact-storage`
is installed and its protocol marker is visible. Existing inline module operations remain available.
NFS access assumes the configured SSH user's numeric UID and primary GID are consistent across nodes.

`modules.<module-id>.installOptions` supplies persistent defaults for that module's manual and automatic
installs. Values are validated against the module manifest before SSH work, and options passed directly
to `cluster_install_module` take precedence. Editing them does not reconfigure an installed node; they
apply to the next install that runs. Corpus Search accepts `small-arxiv-cs`, `medium-arxiv-cs`,
or `large-arxiv-cs`; its optional `categories` list replaces the packaged topic list. See the
[Corpus Search quickstart](../modules/corpus-search/CorpusSearch.md#quickstart) for profile behavior and
installation verification.

Lookup order for the inventory: `VANTA_CONFIG` → `cluster.config.local.json` → `cluster.config.json`,
searched in the working directory and then next to the installed package. The shipped
`cluster.config.example.json` is never picked up implicitly.

The daemon reads configuration and the local module catalog once at startup. After editing module
defaults or updating module packages, run `npm run build` when source changed and restart the MCP server.

Environment variables (see [.env.example](../.env.example)): `VANTA_CONFIG`, `VANTA_ENV_FILE`,
`VANTA_KNOWN_HOSTS`, `VANTA_KEY_PASSPHRASE`, `VANTA_SSH_PASSWORD`, `VANTA_SUDO_PASSWORD`,
`VANTA_HTTP`, `VANTA_HTTP_TOKEN_FILE`. HTTP mode accepts only `127.0.0.1:PORT`, `localhost:PORT`
(bound to IPv4 loopback), `[::1]:PORT` or `::1:PORT`, ports 1-65535. Non-loopback hosts, missing,
empty, non-regular or group/other-accessible token files fail startup before daemon state is created.
Token-file modes `0600` and `0400` are accepted. Environment values take precedence over `.env`.

## Linux Daemon Hardening

For routine Linux setup, use `npm run service:prepare` and `npm run service:install` as the normal
Vanta user. See the [README walkthrough](../README.md#linux-http-service) and
[helper options](../scripts/README.md#http-service). The helper generates a host-specific unit and
preserves the token across installs; install invokes sudo in your terminal, not in the daemon. The
manual contract below remains useful when another provisioning system manages the service.

Build before starting the service; `ExecStart` runs Node directly, not npm or a build/watch command.
Run one daemon as the normal identity owning the inventory, token, SSH key and approved mounted shares.
Example layout (replace `vanta` and paths with the actual account and checkout):

```ini
[Service]
Type=simple
User=vanta
Environment=HOME=/home/vanta
Environment=VANTA_CONFIG=/home/vanta/.config/vanta/cluster.config.json
Environment=VANTA_ENV_FILE=/home/vanta/.config/vanta/daemon.env
Environment=VANTA_HTTP=127.0.0.1:8092
Environment=VANTA_HTTP_TOKEN_FILE=/home/vanta/.config/vanta/http-token
Environment=TMPDIR=/run/vantamcpd
WorkingDirectory=/srv/VantaMCPd
ExecStart=/usr/bin/node /srv/VantaMCPd/dist/index.js
RuntimeDirectory=vantamcpd
RuntimeDirectoryMode=0700
UMask=0077
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=yes
ReadWritePaths=/home/vanta/.config/vanta /home/vanta/.vanta /home/vanta/vanta-downloads /run/vantamcpd
Restart=on-failure
KillSignal=SIGTERM
TimeoutStopSec=15
StandardOutput=journal
StandardError=journal
```

Provision those directories and the token before starting. Keep the checkout, `dist`, `modules`, SSH
private key and optional environment file readable. The inventory is **not** in the read-only checkout
in this example because hardware refresh atomically replaces it. No daemon HTTP diagnostics go to
stdout. A changed inventory, catalog, token, Origin list or public URL requires a daemon restart.

### Host Write Paths

These are all host-side writes in Linux HTTP mode; paths are configuration- or argument-dependent:

| Writable Path | Operations And Reason |
| --- | --- |
| Directory containing `VANTA_CONFIG` | Hardware and GPU refresh update the inventory through `.<inventory-name>.<pid>.tmp` plus rename; allow the **directory**, not just the inventory file |
| Parent directory of `VANTA_KNOWN_HOSTS`, default `~/.vanta` | Creates the directory and writes `known_hosts.json` on first SSH host-key pinning |
| `monitoring.logDir`, default `~/.vanta/logs` | Creates the directory, appends `vanta-YYYY-MM-DD.jsonl`, and deletes old daily logs under the retention budget |
| Explicit `cluster_download.localPath` destinations | SFTP `fastGet` creates/truncates the requested local file; its parent must already exist. Relative paths resolve against `WorkingDirectory`; `~` uses HOME. Grant a dedicated downloads directory instead of making the checkout writable |
| `os.tmpdir()`, normally `/tmp`, or the configured `TMPDIR` | Creates and removes private `vanta-source-*` and `vanta-export-*` directories containing staged `content` during SMB/artifact imports and exports. `PrivateTmp=yes` is suitable; the example redirects these to the service runtime directory |
| Approved read-write SMB source roots (`mountPath` plus `root`) | Startup/write probes and exports create `.vanta-check-write-*`, `.vanta-export-*`, `.vanta-probe-*` files, hard-link publication, then exact temporary cleanup; successful exports retain the new destination file. Add each approved root to `ReadWritePaths=` only when write access is intended |

Read-only source browsing needs no writable source root. SFTP uploads and artifact uploads read host
files; they do not create an additional host-side cache. Module packages/assets and the HTTP token
are read-only at runtime. There is no local HTTP session store or local job-state file. Durable job
state/logs are on **managed nodes**, under `/var/lib/vantamcpd/jobs`; job runners under
`/opt/vantamcpd/job-runner` and module staging/installation are also remote. They do not belong in the
host service's `ReadWritePaths=`. Journald manages stdout/stderr storage outside this process.

The allowlist is an OS permission boundary, not a way to make arbitrary local file operations work:
downloads outside it should fail. Host read permissions remain powerful because authenticated MCP
clients may request local-file uploads. Do not give the service root or a broadly writable HOME.

Linux SMB access uses direct filesystem APIs against an **administrator-mounted**, encrypted CIFS
share (`vers=3.1.1,seal`), validated through `/proc/self/mountinfo`. An administrator normally needs
`cifs-utils`/`mount.cifs` and host mount privileges, usually sudo, to provision it **outside** this
service. Vanta itself neither mounts shares, invokes `smbclient`/sudo on the host nor reads mount
credentials; `NoNewPrivileges=yes` is compatible. Ensure the mounted share is visible inside the
service's mount namespace and supports the required hard-link/no-overwrite publication operation.
`ReadWritePaths=` cannot make a server-side or mount-level read-only share writable.

### Safe Gateway Check

Use a temporary HOME, inventory, known-hosts store and log directory; disable both
`defaults.autoDiscoverHardware` and `defaults.autoUpdateModules`, give it a missing temporary SSH key,
and use only `192.0.2.x` TEST-NET nodes. Do not use the real inventory, `~/.vanta` or `~/.ssh`.
Bind MCP to `127.0.0.1:18092` and set `monitoring.port` to `17420`. The automated
`node --test test/http.test.mjs` fixture does this with dynamically allocated non-default ports and
an in-process authenticated prefix-stripping proxy. No Traefik installation is required for it.

For a running throwaway daemon, with `TOKEN_FILE` pointing to its `0600` temporary token:

```bash
MCP_URL=http://127.0.0.1:18092/mcp
HEADERS=$(mktemp)
curl -sS -N -D "$HEADERS" "$MCP_URL" \
  -H "Authorization: Bearer $(cat "$TOKEN_FILE")" \
  -H 'Accept: application/json, text/event-stream' -H 'Content-Type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"curl-check","version":"1"}}}'
SESSION_ID=$(awk 'tolower($1)=="mcp-session-id:" {gsub("\r","",$2); print $2}' "$HEADERS")
curl -sS -N "$MCP_URL" -H "Authorization: Bearer $(cat "$TOKEN_FILE")" \
  -H 'Accept: application/json, text/event-stream' -H 'Content-Type: application/json' \
  -H "Mcp-Session-Id: $SESSION_ID" -H 'Mcp-Protocol-Version: 2025-03-26' \
  --data '{"jsonrpc":"2.0","method":"notifications/initialized"}'
curl -sS -N "$MCP_URL" -H "Authorization: Bearer $(cat "$TOKEN_FILE")" \
  -H 'Accept: application/json, text/event-stream' -H 'Content-Type: application/json' \
  -H "Mcp-Session-Id: $SESSION_ID" -H 'Mcp-Protocol-Version: 2025-03-26' \
  --data '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
curl -sS -N "$MCP_URL" -H "Authorization: Bearer $(cat "$TOKEN_FILE")" \
  -H 'Accept: application/json, text/event-stream' -H 'Content-Type: application/json' \
  -H "Mcp-Session-Id: $SESSION_ID" -H 'Mcp-Protocol-Version: 2025-03-26' \
  --data '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"cluster_list_nodes","arguments":{}}}'
curl -sS -X DELETE "$MCP_URL" -H "Authorization: Bearer $(cat "$TOKEN_FILE")" \
  -H 'Accept: application/json, text/event-stream' -H "Mcp-Session-Id: $SESSION_ID"
rm "$HEADERS"
```

Do not run with shell tracing, print the token or request verbose curl headers. Use SIGTERM on the
temporary daemon's PID and wait for exit 0; confirm both test ports are free before removing its
temporary directory. The checked flow returns 200, 202, 200 (including `cluster_list_nodes`), 200,
then 200 on DELETE; subsequent use of the deleted session receives 404.

### Gateway Validation

Validated on Linux with system Node `24.24.0`, npm `11.21.3` and locked MCP SDK `1.30.0`:

- `npm ci`, `npm run build`, `npm test`: 236 tests, 231 passed, five skipped, no failures.
  Skips: Windows SMB helper, opt-in live SMB workflow, and three Pillow-dependent operations.
- Curl on MCP `18092`, dashboard `17420`, proxy `18000`: initialize, initialized, 100 `tools/list`
  requests (38 tools), harmless `cluster_list_nodes`, DELETE and stale-session rejection all passed.
  The prefix proxy served the page, assets and summary API. Automated proxy coverage also receives
  real audit events over SSE. SIGTERM exited 0 and released all test ports.
- RSS from `/proc/<pid>/status`: 113068 KiB idle (110.4 MiB), peak 131892 KiB (128.8 MiB) during
  `tools/list`, sampled every 2 ms over 340 samples. These are small TEST-NET inventory measurements,
  not a memory cap or a sizing guarantee for real workloads, 16 sessions, transfers or a full audit log.
- Linux prerequisite checks, POSIX wrapper syntax/help from another directory, and mocked preparation
  check/install/idempotence passed. No real nodes were enrolled. No enrollment-helper code fix was
  required. Approved portability fixes pin arXiv profiles to their existing CRLF content identities and
  put image broker self-test state in a temporary directory instead of `/var/lib`.
- Chromium 150 rendered the prefixed dashboard at desktop and mobile widths, with live SSE and loaded
  assets; same-origin GET and EventSource omitted Origin. Firefox launch remains blocked by missing
  host libraries. To enable local browser checks, an administrator can run
  `sudo npm exec --yes --package=playwright -- playwright install-deps chromium firefox`.
- The unchanged lockfile reports 11 production dependency advisories: six moderate, three high, two
  critical. Automatic forced fixes upgraded Zod incompatibly; those dependency edits were restored
  with user approval. Resolve advisories as a separate reviewed update before production exposure.

### Real Node Enrollment

Stop here for interactive enrollment. Run these commands yourself on the Vanta host; login/sudo
passwords and disk-role decisions must stay in your terminal, never agent input or chat:

```bash
cd /srv/VantaMCPd # use your actual checkout, e.g. ~/VantaMCPd
test -e cluster.config.local.json || cp cluster.config.example.json cluster.config.local.json
chmod 600 cluster.config.local.json
${EDITOR:-nano} cluster.config.local.json
sh scripts/bootstrap.sh
npm run discover -- --assign
sh scripts/prepare-nodes.sh --check
sh scripts/prepare-nodes.sh
```

Edit node names, real addresses, SSH user/key paths, roles and matching storage blocks first. Bootstrap
already runs discovery with `--assign` after key/sudo setup; the explicit discover step above is safe
to repeat. To preview preparation for just one enrolled node, add `--nodes NAME`. Stop before the
final install command to review missing packages and storage targets. Back up an existing inventory
instead of overwriting it, and stop/restart the daemon around inventory edits or discovery.

---

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `node`/`npm` not recognized | Install Node.js 20.11+; on Windows, `scripts/install-prereqs.ps1` can do this |
| `ssh not found` | Install an OpenSSH client; on Windows use Optional Features, on Debian/Ubuntu install `openssh-client` |
| `No cluster inventory found` | Create `cluster.config.local.json` from `cluster.config.example.json` and edit it |
| `Private key not found` | Complete the matching [host enrollment](HostSetup.md) path |
| Node reimaged / new node added | Update the inventory, then repeat enrollment and node preparation |
| `sudo: a password is required` | Repeat node enrollment, or set `"sudo": "password"` and provide `VANTA_SUDO_PASSWORD` securely |
| `Host key mismatch` / `REMOTE HOST IDENTIFICATION HAS CHANGED` | Node reimaged? `.\scripts\bootstrap.ps1 -Nodes <node> -ResetHostKey` clears both stores; manually, remove the entry from `~/.vanta/known_hosts.json` and run `ssh-keygen -R <host>` |
| `Could not get lock /var/lib/dpkg/lock` | Unattended-upgrades is running; retry — apt calls already use `DPkg::Lock::Timeout=300` |
| `npm warn allow-scripts … not yet covered by allowScripts` | A dependency's install script needs review: `npm approve-scripts <pkg>` or `npm deny-scripts <pkg>` |
| `sfdisk: command not found` | Debian 12 ships it in the separate `fdisk` package; `cluster_swap` falls back to `parted` |
| Swap gone after a reboot | `cluster_swap { action: "persist" }` — the entry was never in `/etc/fstab` |
| GPU promotion log ends with `INCOMPLETE` | The kernel module could not load in place; reboot the node and run `cluster_gpu { action: "enable" }` again |
| GPU module reports `unknown` compatibility | The accelerator is not in the inventory yet; `cluster_gpu { action: "check" }`, then `cluster_hardware { refresh: true }` |
| Containers lose GPU access after a driver upgrade | The CDI spec pins driver paths; re-run `cluster_gpu { action: "enable" }` to regenerate it |
| Daemon not listed by the agent | Run `npm run build`, verify the absolute stdio paths, then restart/reprobe it in the client |
| Daemon says authentication failed after bootstrap | The daemon loaded the inventory at start-up; restart it |
| Dashboard not reachable | Check the daemon's stderr for `monitor dashboard: http://127.0.0.1:7420`; port in use → change `monitoring.port` |
| `~/.vanta/logs` growing | Capped by `monitoring.maxLogMb` (default 64MB); oldest days are pruned automatically |
| Dashboard loads but is unstyled / empty | Assets missing from `dist/web`; run `npm run build`, not bare `tsc` |
| `monitor web server error: ... EADDRINUSE` | Another instance already holds the port; stop it or change `monitoring.port` |
| apt upgrade times out | Pass a larger `timeoutMs`; these boards are slow |

---

## MCP Client Integration

VantaMCPd defaults to a local stdio server. Stdio clients launch the same built entry point:

```
command: node
args:    ["<repo>/dist/index.js"]
env:     { "VANTA_CONFIG": "<repo>/cluster.config.local.json" }
```

Exact current setup for VS Code/Copilot, Claude Code, Hermes Agent, OpenClaw, and generic clients is in
[MCP client integration](Clients.md). Each stdio client launches its own process; use different
`monitoring.port` values if more than one process must run concurrently.
For remote or simultaneous clients, prefer [one authenticated HTTP daemon](Clients.md#remote-http-behind-an-authenticating-reverse-proxy).
