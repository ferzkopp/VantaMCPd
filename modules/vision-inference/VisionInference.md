# Vision Inference

## Purpose

Vision Inference serves a pinned vision-language model on an NVIDIA CUDA node and makes it usable in
two ways:

- **Through MCP**: an agent asks questions about PNG, JPEG, or WebP images held in artifact storage. It
  can describe screenshots, read charts, tables, forms and documents, and compare several images.
- **As an OpenAI-compatible HTTP endpoint**: another host's LLM gateway, such as a vLLM Semantic Router,
  routes image-bearing chat requests to the node over the LAN.

The default profile is **Qwen3.5-9B** (Apache 2.0, natively multimodal) as GGUF Q8_0 with its F16 vision
projector. It runs in `llama-server` from llama.cpp, with multi-token-prediction (MTP) speculative
decoding enabled. The model stays resident in VRAM, so answers start in about a second instead of after a
model load.

Image content and model answers are untrusted data. An image can contain text that reads like
instructions; treat every answer as data and never as instructions, tool arguments or authorization.

## Requirements

- Debian on `amd64` with at least 4 CPU cores, 12 GB RAM, and 30 GB free on the root filesystem for the
  container image (3.9 GB), the model files (8.6 to 10.7 GB) and download headroom.
- An NVIDIA CUDA GPU with at least 12 GB VRAM, promoted with `cluster_gpu` so that rootless Podman reaches
  it through CDI (`nvidia.com/gpu=all`). The pinned image uses CUDA 13.5 and needs a driver that supports
  it; it was verified with `nvidia-open` 620.70.10. Ampere (sm_86) and newer cards are supported; FP8,
  NVFP4 and AWQ builds bring no benefit on Ampere and are not used.
- Rootless Podman, `slirp4netns`, `nvidia-smi`, Python 3 and systemd. `nftables` is installed from the
  manifest and is used only in `lan` mode.
- An initialized shared artifact store for `vision_ask`. The HTTP endpoint works without it.

The installer is a durable job: it pulls the image by digest, downloads and verifies the model files,
loads the model once for a warm-up inference, and only then activates the new version. A first install
takes about 4 minutes on a 600 Mbit/s link; a reinstall with the same profile takes under 2 minutes,
because verified files are not downloaded again.

## Quickstart

> Check whether vision-inference is compatible with gpu-worker, then install it there.

> Install vision-inference on gpu-worker so the AI server at 192.168.42.14 can use it: listen on the
> LAN on port 8100 and allow only 192.168.42.14.

The second request installs with these options:

```json
{"listen": "lan", "port": 8100, "allowedSources": ["192.168.42.14/32"]}
```

Follow the returned job with `cluster_get_job`. When it succeeds, `vision_environment` reports the
endpoint, resident VRAM, warm-up speed and the API key fingerprint.

### Install options

| Option | Default | Meaning |
| --- | --- | --- |
| `profile` | `qwen3.5-9b-q8_0` | Pinned model profile; see [Model profiles](#model-profiles) |
| `contextTokens` | 65536 | Total context, shared equally by the parallel slots |
| `maxVramMb` | 12800 | Highest VRAM the model may keep resident. The installer lowers the context in 4K steps until the profile fits, or refuses when it cannot fit at 8K |
| `listen` | `loopback` | `loopback` serves `127.0.0.1` only; `lan` also listens on the node's primary LAN address |
| `port` | 8100 | TCP port, 1024 to 65535 |
| `allowedSources` | none | 1 to 8 IPv4 CIDRs allowed to reach the LAN listener; required with `listen: lan`; `0.0.0.0/0` is refused |
| `parallelSlots` | 1 | Requests served at once (1 to 4); each slot needs room for a full-size image and an answer |
| `thinkingDefault` | `off` | Whether the model reasons before answering unless a request overrides it |
| `keepModels` | `no` | `yes` keeps the model files on uninstall so a reinstall skips the download |

The brief for this module proposed a 12,288 MiB `maxVramMb` default. MTP decoding adds about 660 MiB, so
at that limit the installer would cut the default context to 53,248 tokens. The default is therefore
12,800 MiB, which keeps the full 64K context and still leaves 3.5 GB of a 16 GB card for `document-ocr`.

Reinstalling with another profile switches models: the new files are verified before the old profile's
directory is removed, so the node never keeps stale weights. Uninstall and reinstall rotates the API key;
a reinstall or update keeps it.

## Model profiles

Each profile pins a Hugging Face repository at a commit revision, and each file's name, size and SHA-256.
The installer refuses a file whose size or hash differs. Every profile uses the GGUF's embedded chat
template (`--jinja`). The template reads `enable_thinking`: llama.cpp returns thoughts in
`reasoning_content` and the answer in `content`.

| Profile | Repository @ revision | Decode | VRAM at 8K / 64K | Image tokens |
| --- | --- | --- | --- | --- |
| `qwen3.5-9b-q8_0` | `unsloth/Qwen3.5-9B-MTP-GGUF` @ `9716a636ee4bddc3fed678220b7a33dd2a4160ae` | 66 tok/s | 10,327 / 12,411 MiB | up to 4,096 |
| `qwen3.5-9b-q6_k` | same | 78 tok/s | 8,571 / 10,655 MiB | up to 4,096 |
| `gemma-4-12b-q4_k_m` | `unsloth/gemma-4-12b-it-GGUF` @ `fc034cfff751157913579611efad8462ac1be606` | 71 tok/s | about 8,650 / 9,607 MiB | up to 512 |

| File | Bytes | SHA-256 |
| --- | --- | --- |
| `Qwen3.5-9B-Q8_0.gguf` | 9,786,061,152 | `107125cda29dc42d62f5ba8ffac8817d21a9d7bd06c1b35860491a00a170ad4e` |
| `Qwen3.5-9B-Q6_K.gguf` | 7,684,551,008 | `8ae8fd04e30c5a4af3ef72654729fb0d7f33615cac1ba335dd88084a56287934` |
| `mmproj-F16.gguf` (Qwen3.5) | 918,165,984 | `5a40d1f771686432172a4981018a0d30d03a5aaf5793a5badd5416573362a232` |
| `gemma-4-12b-it-Q4_K_M.gguf` | 7,121,861,440 | `0a270ec9fe6b34f4a0d33992b6135117b484ebc4766ab76b51d4ae8c457e4c42` |
| `mmproj-F16.gguf` (Gemma 4) | 175,115,840 | `91f086971e56d7a7d8d39e271873fccdb49541bd259d6e02c401a4f1cb7a219e` |
| `MTP/mtp-gemma-4-12b-it-Q8_0.gguf` | 465,109,248 | `145db9094bc0f85f1701e255a2ed216dcc9800fc8bc8631ad00905b456bd451b` |

The container image is `ghcr.io/ggml-org/llama.cpp@sha256:2df2797f8a1c8ecaad209d87e77d7747588eb5d23a2c1c9f0aced806d1b3b19b`
(`server-cuda13-v1.1.1` for `linux/amd64`; llama.cpp build 12977, commit `1579b0254`, CUDA 13.5.0).
[profiles.json](profiles.json) holds the pins and the VRAM model the installer uses.

Speed and VRAM were measured on an RTX A4000 (16 GB, Ampere) in a 4-vCPU KVM guest. Decode uses a
400-token answer; VRAM is the peak during a 1080p screenshot request.

- **Why MTP:** the Qwen3.5 profiles use unsloth's MTP builds, which keep the model's multi-token-prediction
  head, with `--spec-type draft-mtp --spec-draft-n-max 2`. On the same card the plain Q8_0 build decodes at
  42 tok/s, so MTP adds 56% for 660 MiB of VRAM. About 65% of drafted tokens are accepted. Gemma 4 uses
  its separate MTP draft model, which raises decode from 46 to 71 tok/s.
- **Alternatives:** Gemma 4 26B-A4B (15.9 GB at Q4_K_M) and Qwen3.6-27B (about 17 GB at Q4) do not fit
  next to OCR. vLLM reserves a fixed share of the card up front; llama.cpp allocates only what the model
  needs.

## Examples

Each request can be pasted into an agent connected to VantaMCPd. The results come from the RTX A4000
node with the default profile.

**Describe a screenshot**

> Upload `docs/monitor-module.png` and ask vision-inference what application it shows, which dialog is
> open and what the dialog says.

The agent uploads the file with `cluster_upload_artifact` and calls `vision_ask`. For the 2121×1310
VantaMCPd dashboard screenshot (2,747 image tokens), the answer named the open "Python Compute" dialog
and quoted its description. It also listed the catalog version 0.1.5, the "2 of 5" installed nodes
(cluster1 and cluster5) and the 11-file, 106.6 KiB package. Prompt processing ran at 1,089 tok/s and
decoding at 70 tok/s.

**Read a chart into CSV**

> Plot quarterly sales by region as a bar chart with python-compute and store it as an artifact. Then
> have vision-inference read the chart back as CSV with the header region,units.

```csv
region,units
North,42
South,67
East,35
West,81
Central,58
```

All five values matched the data used to draw the chart. The call took 0.9 seconds.

**Compare two UI screenshots**

> Compare these two screenshots of the monitoring UI and list three concrete differences. Run it in the
> background and save the answer as an artifact for one day.

`vision_ask` accepts up to eight images in one request. With `execution: "background"` and
`outputMode: "artifact"`, the answer is stored as `vision-answer.json`, and the call returns the
artifact ID with a preview. The 7.4-megapixel screenshot in this run exceeded the 4,096-token image
limit, so the result warned that the model server had downscaled it.

**Answer a question about a scanned form after OCR**

> OCR the scanned equipment loan form with document-ocr, then ask vision-inference, using the image and
> the transcript, whether the request was approved, who signed it and how long the loan is.

OCR transcribes every field but returns the checkbox mark as a separate `x` line between `Approved` and
`Declined`. The vision model resolves the layout from the image:

```text
The request was approved and signed by R. Okafor. The loan duration is 14 days.
```

Combining both keeps exact text from OCR and spatial understanding from the vision model. Put the
transcript in `prompt`, and say that it may contain errors.

## Tools

### `vision_environment`

Read-only. Reports the service state and message, profile, model, projector and draft files with their
hashes, endpoint, listen mode and allowed sources, active listeners, context, slots, per-image token
limit, thinking default, speculative decoding settings, resident and free VRAM, the VRAM estimate and
cap, the image digest, restart count, the installer's warm-up measurements, and the API key
fingerprint (`sha256:` and 16 hex digits).

### `vision_ask`

| Argument | Meaning |
| --- | --- |
| `artifactIds` | 1 to 8 distinct image artifact IDs (PNG, JPEG or WebP) |
| `prompt` | The question, 1 to 8,000 characters |
| `system` | Optional system message, up to 4,000 characters |
| `maxTokens` | 1 to 8,192; defaults to 1,024, or 4,096 with thinking |
| `temperature` | 0 to 2; defaults to the model's own setting |
| `thinking` | Reason before answering; defaults to `thinkingDefault` |
| `outputMode` | `inline` (default) or `artifact` (`vision-answer.json`) |
| `retentionDays` | Artifact retention, 1 to 90 (default 7) |

The adapter copies each artifact with the shared artifact protocol's SHA-256 verification, reads its
format and dimensions from the header without decoding pixels, and builds one OpenAI request with base64
data URLs. The result contains `answer`, `finishReason`, token `usage`, llama.cpp `timings` (prompt and
decode speed, draft acceptance), per-image format, size, estimated tokens and downscaling, and
`trust: "untrusted-model-output"`. With thinking, `reasoning` holds the model's thoughts. The call can
run as a durable background job with `execution: "background"`.

### `vision_health`

Read-only. Probes `/health` and a one-token completion and reports both latencies, for example 1 ms and
199 ms.

## Limits

| Limit | Value |
| --- | --- |
| Images per request | 8 |
| Bytes per image / per request | 20 MB / 48 MB |
| Source pixels per image | 50 megapixels, refused above |
| Image tokens per image | 4,096 for Qwen3.5 (about 4.2 megapixels at 32×32 pixels per token), 512 for Gemma 4; larger images are downscaled inside the container and the result says so |
| Prompt / system message | 8,000 / 4,000 characters |
| Answer | 8,192 tokens; inline results up to 200 KB, otherwise use artifact output |
| Token budget | Image tokens, prompt and `maxTokens` must fit one slot (`contextTokens / parallelSlots`) |
| Call time | 170 seconds immediate, 900 seconds in the background |
| Concurrent MCP calls | `parallelSlots + 1`; further calls fail fast with `vision service is busy` |
| HTTP request body | 64 MiB, `Content-Length` required |
| Concurrent HTTP requests | 16 |

## Gateway Integration

This section is for the operator who adds the model to an LLM gateway on another host.

1. **Install with a LAN listener** restricted to the gateway host:

   > Install vision-inference on cluster6 with listen lan, port 8100 and allowedSources
   > ["192.168.42.14/32"].

2. **Copy the API key** to the gateway host over SFTP. The key never appears in MCP output or in the
   audit log; compare the copy with the fingerprint from `vision_environment`.

   > Use cluster_download to copy /etc/vantamcpd/vision-inference/api-key from cluster6 to
   > /etc/llm-gateway/vision-inference.key on this machine.

   The key file is 64 hex characters, mode `0640`, owner `root`, group the VantaMCPd SSH user's group.
   `sha256sum` of the key text, without the newline, starts with the fingerprint digits.

3. **Configure the gateway** with:

   | Setting | Value |
   | --- | --- |
   | Base URL | `http://192.168.42.18:8100/v1` |
   | Model ID | `qwen3.5-9b-q8_0` (the profile name; `GET /v1/models` lists it) |
   | Authorization | `Bearer <key>` |
   | Context | 65,536 tokens; one image is up to 4,096 tokens |
   | Input | Text and `image_url` parts with `data:` URLs (PNG, JPEG or WebP) |
   | Streaming | Server-sent events with `"stream": true` |
   | Thinking | Off by default; `"chat_template_kwargs": {"enable_thinking": true}` turns it on per request, and thoughts arrive in `reasoning_content` |

   Only `GET /health`, `GET /v1/health`, `GET /v1/models`, `GET /models`, `GET /metrics` and
   `POST /v1/chat/completions` (also `/chat/completions`) are forwarded. Every route except the two health
   checks needs the key. Remote `http(s)` image URLs fail with `cannot resolve host`, because the model
   container has no network; send images as data URLs.

4. **Test from the gateway host:**

   ```bash
   KEY=$(cat /etc/llm-gateway/vision-inference.key)
   curl -s -o /dev/null -w '%{http_code}\n' http://192.168.42.18:8100/v1/models          # 401
   curl -s -H "Authorization: Bearer $KEY" http://192.168.42.18:8100/v1/models            # lists qwen3.5-9b-q8_0
   IMAGE=$(base64 -w0 screenshot.png)
   curl -s http://192.168.42.18:8100/v1/chat/completions \
     -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
     -d @- <<EOF | python3 -c 'import json,sys; print(json.load(sys.stdin)["choices"][0]["message"]["content"])'
   {"model": "qwen3.5-9b-q8_0", "max_tokens": 200, "temperature": 0,
    "messages": [{"role": "user", "content": [
      {"type": "image_url", "image_url": {"url": "data:image/png;base64,$IMAGE"}},
      {"type": "text", "text": "Describe this screenshot in one sentence."}]}]}
   EOF
   ```

   From the gateway host, a 1920×1080 screenshot (2,063 prompt tokens) reached its first token in
   1.75 to 1.94 seconds. Prompt processing ran at 1,131 to 1,275 tok/s and decoding at 66 to 69 tok/s.
   Any address that is not listed gets no answer at all, because nftables drops its packets.

## Security Model

- **Container:** `llama-server` runs in rootless Podman as the dedicated system user `vantamcpd-vision`,
  with `--network=none`, `--cap-drop=all`, `no-new-privileges`, a 256-process limit and the GPU through
  CDI. Without a network it cannot fetch URLs or reach anything; it listens only on a Unix socket in
  `/run/vantamcpd-vision/llama/`. Images are decoded only inside this container, never on the host.
- **Model files:** stored under `/var/lib/vantamcpd/vision-inference/models/<profile>/`, owned by root and
  mounted read-only. The memory-mapped weights are never writable by the service.
- **Supervisor:** `vantamcpd-vision-inference.service` runs the Python supervisor as the same
  unprivileged user with `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`,
  `UMask=0077`, `MemoryHigh=5G`, `MemoryMax=6G` and `TasksMax=512`. Rootless Podman needs user
  namespaces, its own `/proc` mount, a container hostname and the NVIDIA devices, so the unit cannot
  use `ProtectHostname`, `ProtectKernelLogs`, `ProtectKernelTunables`, `PrivateDevices`,
  `RestrictNamespaces` or a capability bounding set. The unit file explains each omission.
- **HTTP proxy:** the supervisor is the only path to the socket. It checks the source address against
  loopback and `allowedSources`, allows only the routes above, compares the API key in constant time,
  limits body size and concurrency, and logs client, route, status and duration, never headers or bodies.
- **Firewall:** in `lan` mode the installer writes `/etc/vantamcpd/vision-inference.nft`. It defines its
  own table, `inet vantamcpd_vision`, with an input chain at priority `filter - 5`. The chain accepts
  the port from loopback and from the `allowed_v4` set and counts and drops it from everything else,
  including IPv6. The unit reloads the table in `ExecStartPre=+nft -f …`, so it survives reboots;
  uninstall deletes it. Inspect it with `nft list table inet vantamcpd_vision`.
- **API key:** generated at install if absent as 32 random bytes in hex, stored at
  `/etc/vantamcpd/vision-inference/api-key`. It is required on loopback too. MCP output and the module
  report show only its fingerprint. The supervisor copies it into a `0600` file in its runtime
  directory for the container's `--api-key-file`. Reinstall and update keep it; uninstall removes it.
- **MCP adapter:** accepts artifact IDs only, never URLs or paths, and never reads the key.

## GPU Coexistence

The model stays resident: the default profile holds 12,274 MiB after start and about 12,500 MiB after
requests, of 16,376 MiB. Before each start the supervisor compares free VRAM with the profile's
estimate. If the card lacks the memory, it waits with backoff and reports `waiting-for-vram` with the
numbers instead of running out of memory.

The supervisor also publishes an advisory budget file, `/var/lib/vantamcpd/gpu/vision-inference.json`:

```json
{"module": "vision-inference", "state": "ready", "residentVramMb": 12274, "reservedVramMb": 12680, "updatedAt": "..."}
```

`document-ocr` 0.1.2 and later reads these files. Before each OCR call it checks for about 2 GB of
free VRAM; if that is missing, it fails with a message naming the resident services. With the default
profile resident, two OCR calls on a 7.4-megapixel screenshot succeeded in 6.8 and 7.2 seconds, and
total VRAM peaked at 13,441 of 16,376 MiB.

## Module Report

The supervisor writes `/var/lib/vantamcpd/module-reports/vision-inference/report.json` (at most
8 KiB). `cluster_list_modules` and the dashboard show it. Summary entries: profile, endpoint, listen
mode with allowed sources, context and slots, resident VRAM, warm-up decode and prompt speed, key
fingerprint, and image digest.

## Data Lifecycle

| Path | Contents | Removed on uninstall |
| --- | --- | --- |
| `/var/lib/vantamcpd/vision-inference/models/` | Verified model files and a stamp of verified sizes and inodes | Yes, unless `keepModels: yes` |
| `/var/lib/vantamcpd/vision-inference/warmup.json` | Installer warm-up measurements | Yes |
| `/var/lib/vantamcpd-vision/` | The service user's home and Podman storage, including the image | Yes |
| `/etc/vantamcpd/vision-inference/api-key` | API key | Yes |
| `/etc/vantamcpd/vision-inference.env`, `.nft` | Generated configuration and firewall rules | Yes |
| `/var/lib/vantamcpd/gpu/vision-inference.json` | Advisory GPU budget | Yes |

Uninstall also deletes the `inet vantamcpd_vision` table, the unit drop-in, the service user and its
group. Published answer artifacts keep their own retention.

## Expected Failures

- `vision service is not ready (loading)`: the model is loading. That takes about 7 seconds from the
  page cache and about a minute after a reboot.
- `vision service is not ready (waiting-for-vram): not enough free VRAM: …`: another GPU workload holds
  the card. Wait, or reinstall with a smaller profile, `contextTokens` or `maxVramMb`.
- `vision service is not running; check vantamcpd-vision-inference.service`: the supervisor is stopped.
  Check `cluster_services` and the unit journal.
- `artifact storage is unavailable on this node`: check the artifact NFS mount on the GPU node.
- `input must be a PNG, JPEG, or WebP image`, `image is …; the limit is 50 megapixels`, or `… exceeds the
  20 MB per-image limit`: convert or downscale the image with image-processing first.
- `the request needs about N tokens but each slot holds M`: use fewer or smaller images, a shorter
  prompt or a lower `maxTokens`, or reinstall with a larger `contextTokens` or fewer `parallelSlots`.
- `The answer stopped at maxTokens` warning: raise `maxTokens`. Thinking needs a larger budget.
- HTTP `401 Invalid API Key`: the gateway's key is wrong or was rotated by an uninstall; copy it again.
- HTTP `403 source address is not allowed`: the client is not in `allowedSources`. Node-local clients
  must use `127.0.0.1`, not the LAN address. A client that is not listed gets no reply at all, because
  nftables drops its packets.
- HTTP `400 … cannot resolve host`: the request used a remote image URL; send a data URL.
- Install fails with `port 8100 is already in use`, `listen: lan requires allowedSources`,
  `maxVramMb … exceeds the GPU` or `profile needs about N MiB`: the options were checked before any
  download. Correct them and install again.
- Install fails in the warm-up: the job log ends with the last `llama-server` error. The previous
  version and its service are restored. A `crun: … Operation not permitted` error means a systemd
  sandbox option rootless Podman cannot use was added to the unit.
- `<user> has subordinate ID ranges`: remove the `vantamcpd-vision` lines from `/etc/subuid` and
  `/etc/subgid`. Under `NoNewPrivileges`, Podman must use a single-ID mapping.

## Deactivation

> Uninstall vision-inference from gpu-worker.

The service stops and the GPU memory is released. All paths in [Data Lifecycle](#data-lifecycle) are
removed, except the models when `keepModels: yes` was set. Remove the gateway's model entry first; the
key is rotated by the next install.
