#!/usr/bin/env python3
"""Supervisor for the vision-inference module.

Runs as the unprivileged vantamcpd-vision user under systemd. It checks free VRAM, starts llama-server in a
rootless, network-less Podman container that listens only on a Unix socket, restarts it with backoff, and
exposes it in two ways:

* an OpenAI-compatible HTTP proxy on 127.0.0.1 (and the LAN address in lan mode) that enforces the API key,
  the allowed sources, a route allowlist and request size limits before forwarding to the socket;
* a length-prefixed JSON broker socket for the MCP adapter (server.py): status, health and chat.

`service.py --warmup` runs the same container once for the installer's smoke test and prints measurements.
"""
import collections
import hmac
import http.client
import http.server
import ipaddress
import json
import logging
import os
import shutil
import signal
import socket
import socketserver
import struct
import subprocess
import sys
import threading
import time
import zlib
from typing import Any
from urllib.parse import urlsplit

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))

from vision_common import (BROKER_SOCKET, GPU_BUDGET_FILE, KEY_FILE, MODEL_ROOT, REPORT_FILE, RUNTIME_DIR, WARMUP_FILE,
                           key_fingerprint, load_profiles, read_key, render_report)

CONTAINER_NAME = "vantamcpd-vision-inference"
LLAMA_DIR = os.path.join(RUNTIME_DIR, "llama")
LLAMA_SOCKET = os.path.join(LLAMA_DIR, "llama.sock")
SECRET_DIR = os.path.join(RUNTIME_DIR, "secrets")
SECRET_FILE = os.path.join(SECRET_DIR, "api-key")
MAX_BROKER_REQUEST = 72 * 1024 * 1024
MAX_BROKER_RESPONSE = 4 * 1024 * 1024
MAX_PROXY_BODY = 64 * 1024 * 1024
MAX_PROXY_CONNECTIONS = 16
LOAD_TIMEOUT = 900
IMMEDIATE_TIMEOUT = 170
BACKGROUND_TIMEOUT = 900
HOP_BY_HOP = {"connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailers",
              "transfer-encoding", "upgrade", "content-length", "server", "date"}
# Path -> (methods, needs key). Everything else is refused before it reaches llama-server.
ROUTES = {
    "/health": ({"GET"}, False), "/v1/health": ({"GET"}, False),
    "/v1/models": ({"GET"}, True), "/models": ({"GET"}, True), "/metrics": ({"GET"}, True),
    "/v1/chat/completions": ({"POST"}, True), "/chat/completions": ({"POST"}, True),
}
NOISY_LOG_PREFIXES = ("llama_model_loader:", "print_info:", "load_tensors:", "llama_context:", "llama_kv_cache",
                      "graph_reserve:", "clip_model_loader:", "load_hparams:", "sched_reserve:", "common_init_from_params:")

logging.basicConfig(level=logging.INFO, format="vision-inference %(levelname)s %(message)s")
LOGGER = logging.getLogger("vision-inference")


class Config:
    def __init__(self, environ: dict[str, str]):
        catalog = load_profiles()
        self.profile_id = environ["VANTA_VISION_PROFILE"]
        self.profile = catalog["profiles"][self.profile_id]
        self.image = catalog["image"]["reference"]
        self.model_id = environ.get("VANTA_VISION_MODEL_ID", self.profile_id)
        self.context = int(environ["VANTA_VISION_CONTEXT"])
        self.slots = int(environ["VANTA_VISION_SLOTS"])
        self.image_max_tokens = int(environ["VANTA_VISION_IMAGE_MAX_TOKENS"])
        self.thinking = environ.get("VANTA_VISION_THINKING", "off")
        self.listen = environ.get("VANTA_VISION_LISTEN", "loopback")
        self.port = int(environ["VANTA_VISION_PORT"])
        self.lan_address = environ.get("VANTA_VISION_LAN_ADDRESS") or None
        self.allowed = [ipaddress.IPv4Network(item) for item in environ.get("VANTA_VISION_ALLOWED_SOURCES", "").split(",") if item]
        self.vram_need = int(environ["VANTA_VISION_VRAM_NEED_MB"])
        self.max_vram = int(environ["VANTA_VISION_MAX_VRAM_MB"])
        self.caller_uid = int(environ["VANTA_VISION_CALLER_UID"])
        self.caller_gid = int(environ["VANTA_VISION_CALLER_GID"])
        self.model_dir = os.path.join(environ.get("VANTA_VISION_MODEL_ROOT", MODEL_ROOT), self.profile_id)

    @property
    def endpoint(self) -> str:
        host = self.lan_address if self.listen == "lan" and self.lan_address else "127.0.0.1"
        return f"http://{host}:{self.port}/v1"

    @property
    def bind_addresses(self) -> list[str]:
        return ["127.0.0.1"] + ([self.lan_address] if self.listen == "lan" and self.lan_address else [])


def load_env_file(path: str) -> dict[str, str]:
    values = {}
    with open(path, encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                key, value = line.split("=", 1)
                values[key] = value
    return values


def container_argv(config: Config) -> list[str]:
    profile = config.profile
    return [
        "podman", "--cgroup-manager=cgroupfs", "run", "--rm", "--replace", "--name", CONTAINER_NAME,
        # No network at all: llama-server cannot fetch image URLs, and the supervisor's proxy is the only way in.
        "--network=none", "--device", "nvidia.com/gpu=all",
        "--security-opt", "no-new-privileges", "--cap-drop=all", "--pids-limit=256", "--log-driver=none",
        "--tmpfs", "/tmp:rw,size=256m",
        # No --userns=keep-id: without overlay ID shifting it chown-copies the whole image on every start.
        "-v", f"{config.model_dir}:/models:ro",
        "-v", f"{LLAMA_DIR}:/run/llama:rw",
        "-v", f"{SECRET_FILE}:/run/secrets/api-key:ro",
        config.image,
        "--model", f"/models/{profile['model']['name']}", "--mmproj", f"/models/{profile['projector']['name']}",
        "--n-gpu-layers", "all", "--ctx-size", str(config.context), "--parallel", str(config.slots),
        "--jinja", "--flash-attn", "on", "--api-key-file", "/run/secrets/api-key", "--metrics",
        "--no-webui", "--no-slots", "--host", "/run/llama/llama.sock", "--alias", config.model_id,
        "--reasoning", config.thinking, "--image-max-tokens", str(config.image_max_tokens), "--timeout", "900",
        *profile.get("speculative", []),
    ]


class UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, path: str, timeout: float):
        super().__init__("localhost", timeout=timeout)
        self.socket_path = path

    def connect(self) -> None:
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.socket_path)


def llama_request(method: str, path: str, body: Any = None, key: str | None = None, timeout: float = 10,
                  socket_path: str = LLAMA_SOCKET) -> tuple[int, Any]:
    connection = UnixHTTPConnection(socket_path, timeout)
    try:
        headers = {"Content-Type": "application/json"}
        if key:
            headers["Authorization"] = f"Bearer {key}"
        payload = json.dumps(body).encode("utf-8") if body is not None else None
        connection.request(method, path, payload, headers)
        response = connection.getresponse()
        raw = response.read(MAX_BROKER_RESPONSE + 1)
        if len(raw) > MAX_BROKER_RESPONSE:
            raise ValueError("model server response exceeded its size limit")
        try:
            return response.status, json.loads(raw) if raw else None
        except ValueError:
            return response.status, raw.decode("utf-8", "replace")[:500]
    finally:
        connection.close()


def gpu_memory() -> dict[str, int] | None:
    try:
        output = subprocess.run(["nvidia-smi", "--query-gpu=memory.total,memory.used,memory.free", "--format=csv,noheader,nounits"],
                                capture_output=True, text=True, timeout=15, check=True).stdout
        total, used, free = (int(part.strip()) for part in output.splitlines()[0].split(","))
        return {"totalMb": total, "usedMb": used, "freeMb": free}
    except (OSError, subprocess.SubprocessError, ValueError, IndexError):
        return None


def resident_vram(uid: int | None = None) -> int | None:
    """Sum the GPU memory of compute processes owned by this user; rootless container root maps to it."""
    uid = os.getuid() if uid is None else uid
    try:
        output = subprocess.run(["nvidia-smi", "--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits"],
                                capture_output=True, text=True, timeout=15, check=True).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    total = 0
    found = False
    for line in output.splitlines():
        try:
            pid, used = (int(part.strip()) for part in line.split(","))
            if os.stat(f"/proc/{pid}").st_uid == uid:
                total += used
                found = True
        except (OSError, ValueError):
            continue
    return total if found else None


def png_bytes(width: int, height: int, pixel) -> bytes:
    rows = b"".join(b"\x00" + b"".join(bytes(pixel(x, y)) for x in range(width)) for y in range(height))

    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(rows, 6)) + chunk(b"IEND", b"")


def warmup_image() -> bytes:
    """A 256x128 image whose left half is red and right half is blue: a vision answer that is easy to check."""
    return png_bytes(256, 128, lambda x, _y: (220, 20, 20) if x < 128 else (20, 40, 220))


def warmup_requests(config: Config, key: str) -> dict[str, Any]:
    import base64

    image = "data:image/png;base64," + base64.b64encode(warmup_image()).decode("ascii")
    kwarg = config.profile["chatTemplate"]["thinkingKwarg"]
    status, vision = llama_request("POST", "/v1/chat/completions", {
        "model": config.model_id, "max_tokens": 64, "temperature": 0, "chat_template_kwargs": {kwarg: False},
        "messages": [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": image}},
                                                  {"type": "text", "text": "Reply with exactly two words: the color of the left half, then the color of the right half."}]}]},
        key, timeout=300)
    if status != 200 or not isinstance(vision, dict):
        raise RuntimeError(f"vision warm-up failed with HTTP {status}: {str(vision)[:300]}")
    answer = str(vision["choices"][0]["message"].get("content") or "").lower()
    if "red" not in answer or "blue" not in answer:
        raise RuntimeError(f"vision warm-up gave an unexpected answer: {answer[:200]!r}")
    # A larger gradient image measures prompt processing on a realistic number of image tokens.
    gradient = png_bytes(1280, 720, lambda x, y: (x * 255 // 1280, y * 255 // 720, 128))
    started = time.monotonic()
    status, prompt = llama_request("POST", "/v1/chat/completions", {
        "model": config.model_id, "max_tokens": 1, "temperature": 0, "chat_template_kwargs": {kwarg: False},
        "messages": [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": "data:image/png;base64," + base64.b64encode(gradient).decode("ascii")}},
                                                  {"type": "text", "text": "Describe the image."}]}]}, key, timeout=300)
    first_token_ms = round((time.monotonic() - started) * 1000)
    if status != 200 or not isinstance(prompt, dict):
        raise RuntimeError(f"prompt warm-up failed with HTTP {status}")
    status, decode = llama_request("POST", "/v1/chat/completions", {
        "model": config.model_id, "max_tokens": 256, "temperature": 0, "chat_template_kwargs": {kwarg: False},
        "messages": [{"role": "user", "content": "Explain in about 200 words how a camera sensor turns light into a digital image."}]},
        key, timeout=300)
    if status != 200 or not isinstance(decode, dict):
        raise RuntimeError(f"decode warm-up failed with HTTP {status}")
    timings = decode.get("timings", {})
    return {
        "visionAnswer": answer[:120],
        "decodeTokensPerSecond": round(float(timings.get("predicted_per_second", 0)), 1),
        "decodeTokens": timings.get("predicted_n"),
        "promptTokensPerSecond": round(float(prompt.get("timings", {}).get("prompt_per_second", 0)), 1),
        "promptTokens": prompt.get("timings", {}).get("prompt_n"),
        "timeToFirstTokenMs": first_token_ms,
        "draftAcceptance": (round(timings["draft_n_accepted"] / timings["draft_n"], 2) if timings.get("draft_n") else None),
    }


class Supervisor:
    def __init__(self, config: Config):
        self.config = config
        self.lock = threading.Lock()
        self.stopping = threading.Event()
        self.process: subprocess.Popen | None = None
        self.output: collections.deque[str] = collections.deque(maxlen=40)
        self.state = {"state": "starting", "message": "starting the supervisor", "since": time.time()}
        self.restarts = 0
        self.resident_mb: int | None = None
        self.key = ""
        self.fingerprint = "missing"
        self.listeners: dict[str, str] = {}
        self.chat_slots = threading.BoundedSemaphore(config.slots + 1)
        self.last_report = 0.0

    def set_state(self, state: str, message: str) -> None:
        with self.lock:
            changed = self.state["state"] != state or self.state["message"] != message
            if changed:
                self.state = {"state": state, "message": message, "since": time.time()}
        if changed:
            LOGGER.info("state=%s %s", state, message)
            self.write_report(force=True)

    def ready(self) -> bool:
        with self.lock:
            return self.state["state"] == "ready"

    def require_ready(self) -> None:
        with self.lock:
            state, message = self.state["state"], self.state["message"]
        if state != "ready":
            raise ValueError(f"vision service is not ready ({state}): {message}")

    def prepare_secret(self) -> None:
        self.key = read_key(KEY_FILE)
        self.fingerprint = key_fingerprint(self.key)
        os.makedirs(SECRET_DIR, mode=0o700, exist_ok=True)
        temporary = SECRET_FILE + ".tmp"
        with open(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as handle:
            handle.write(self.key + "\n")
        os.replace(temporary, SECRET_FILE)

    def status(self) -> dict[str, Any]:
        config = self.config
        with self.lock:
            state = dict(self.state)
        warmup = None
        try:
            with open(WARMUP_FILE, encoding="utf-8") as handle:
                warmup = json.load(handle)
        except (OSError, ValueError):
            pass
        return {
            **state, "since": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(state["since"])),
            "profile": config.profile_id, "label": config.profile["label"], "modelId": config.model_id,
            "repository": config.profile["repository"], "revision": config.profile["revision"],
            "modelFile": config.profile["model"], "projectorFile": config.profile["projector"],
            "draftFile": config.profile.get("draft"),
            "endpoint": config.endpoint, "listen": config.listen, "port": config.port,
            "allowedSources": [str(network) for network in config.allowed], "listeners": dict(self.listeners),
            "contextTokens": config.context, "parallelSlots": config.slots, "slotContextTokens": config.context // config.slots,
            "imageMaxTokens": config.image_max_tokens, "thinkingDefault": config.thinking,
            "speculativeDecoding": " ".join(config.profile.get("speculative", [])) or "off",
            "residentVramMb": self.resident_mb, "vramEstimateMb": config.vram_need, "maxVramMb": config.max_vram,
            "image": config.image, "keyFingerprint": self.fingerprint, "restarts": self.restarts, "warmup": warmup,
        }

    def write_report(self, force: bool = False) -> None:
        if not force and time.monotonic() - self.last_report < 30:
            return
        self.last_report = time.monotonic()
        status = self.status()
        for path, value in ((REPORT_FILE, render_report(status)),
                            (GPU_BUDGET_FILE, {"module": "vision-inference", "state": status["state"],
                                               "residentVramMb": status["residentVramMb"], "reservedVramMb": status["vramEstimateMb"],
                                               "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})):
            try:
                directory = os.path.dirname(path)
                if not os.path.isdir(directory):
                    continue
                if path == GPU_BUDGET_FILE:
                    # The advisory file is pre-created by the installer because its directory is root-owned.
                    with open(path, "r+", encoding="utf-8") as handle:
                        handle.seek(0)
                        handle.truncate()
                        json.dump(value, handle)
                else:
                    temporary = path + ".tmp"
                    with open(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644), "w", encoding="utf-8") as handle:
                        json.dump(value, handle, separators=(",", ":"))
                    # The unit's UMask=0077 would otherwise hide the report from the SSH user's receipt scan.
                    os.chmod(temporary, 0o644)
                    os.replace(temporary, path)
            except OSError as error:
                LOGGER.warning("cannot write %s: %s", path, error)

    def _pump_output(self, process: subprocess.Popen) -> None:
        assert process.stdout is not None
        for raw in process.stdout:
            line = raw.decode("utf-8", "replace").rstrip()
            if not line:
                continue
            self.output.append(line[:300])
            if not line.lstrip(" 0123456789.").startswith(NOISY_LOG_PREFIXES) and "llama_model_loader" not in line:
                LOGGER.info("llama: %s", line[:300])

    def start_container(self) -> subprocess.Popen:
        os.makedirs(LLAMA_DIR, mode=0o700, exist_ok=True)
        try:
            os.unlink(LLAMA_SOCKET)
        except FileNotFoundError:
            pass
        self.output.clear()
        process = subprocess.Popen(container_argv(self.config), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                   stderr=subprocess.STDOUT, start_new_session=True)
        threading.Thread(target=self._pump_output, args=(process,), daemon=True).start()
        self.process = process
        return process

    def stop_container(self, process: subprocess.Popen | None) -> None:
        if process is None:
            return
        try:
            subprocess.run(["podman", "--cgroup-manager=cgroupfs", "stop", "--ignore", "-t", "10", CONTAINER_NAME],
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
        except (OSError, subprocess.SubprocessError):
            pass
        try:
            process.wait(timeout=15)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=10)

    def wait_healthy(self, process: subprocess.Popen, timeout: float) -> bool:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline and not self.stopping.is_set():
            if process.poll() is not None:
                return False
            try:
                status, _ = llama_request("GET", "/health", timeout=5)
                if status == 200:
                    return True
            except (OSError, http.client.HTTPException, ValueError):
                pass
            self.stopping.wait(1)
        return False

    def failure_detail(self, process: subprocess.Popen) -> str:
        lines = [line for line in self.output if " E " in line or "error" in line.lower() or "fail" in line.lower()]
        tail = (lines or list(self.output))[-2:]
        return f"llama-server exited with status {process.returncode}" + (f": {' | '.join(tail)}" if tail else "")

    def run(self) -> None:
        backoff = 5
        while not self.stopping.is_set():
            try:
                self.prepare_secret()
            except (OSError, ValueError) as error:
                self.set_state("failed", f"the API key at {KEY_FILE} is unreadable: {error}; reinstall the module")
                self.stopping.wait(60)
                continue
            memory = gpu_memory()
            if memory is None:
                self.set_state("waiting-for-gpu", "nvidia-smi cannot read the GPU; check the NVIDIA driver")
                self.stopping.wait(min(backoff, 60))
                backoff = min(backoff * 2, 300)
                continue
            if memory["freeMb"] < self.config.vram_need:
                self.set_state("waiting-for-vram", f"not enough free VRAM: the {self.config.profile_id} profile needs about "
                               f"{self.config.vram_need} MiB and {memory['freeMb']} of {memory['totalMb']} MiB is free; "
                               "another GPU workload is using the card")
                self.stopping.wait(min(backoff, 60))
                backoff = min(backoff * 2, 300)
                continue
            self.set_state("loading", f"loading {self.config.profile['model']['name']} into VRAM")
            process = self.start_container()
            started = time.monotonic()
            if self.wait_healthy(process, LOAD_TIMEOUT):
                self.set_state("ready", f"serving {self.config.model_id} at {self.config.endpoint}")
                self.monitor(process)
            if self.stopping.is_set():
                self.stop_container(process)
                break
            self.stop_container(process)
            self.resident_mb = None
            self.restarts += 1
            if time.monotonic() - started > 600:
                backoff = 5
            self.set_state("restarting", f"{self.failure_detail(process)}; retrying in {backoff} s")
            self.stopping.wait(backoff)
            backoff = min(backoff * 2, 300)

    def monitor(self, process: subprocess.Popen) -> None:
        failures = 0
        self.stopping.wait(2)
        self.resident_mb = resident_vram()
        self.write_report(force=True)
        while not self.stopping.is_set() and process.poll() is None:
            self.stopping.wait(15)
            try:
                status, _ = llama_request("GET", "/health", timeout=10)
                failures = 0 if status == 200 else failures + 1
            except (OSError, http.client.HTTPException, ValueError):
                failures += 1
            if failures >= 3:
                LOGGER.warning("llama-server failed three health checks; restarting it")
                return
            measured = resident_vram()
            if measured is not None:
                self.resident_mb = max(measured, self.resident_mb or 0)
            self.write_report()

    def chat(self, body: Any, timeout: float) -> dict[str, Any]:
        if not isinstance(body, dict) or body.get("stream"):
            raise ValueError("chat body must be a non-streaming OpenAI request object")
        self.require_ready()
        if not self.chat_slots.acquire(timeout=10):
            raise ValueError("vision service is busy; retry shortly")
        try:
            status, response = llama_request("POST", "/v1/chat/completions", body, self.key, timeout=timeout)
        except (TimeoutError, socket.timeout) as error:
            raise ValueError(f"the model did not answer within {round(timeout)} seconds") from error
        finally:
            self.chat_slots.release()
        if status != 200 or not isinstance(response, dict):
            detail = response.get("error", {}).get("message") if isinstance(response, dict) and isinstance(response.get("error"), dict) else response
            raise ValueError(f"model server returned HTTP {status}: {str(detail)[:300]}")
        return response

    def health(self) -> dict[str, Any]:
        result: dict[str, Any] = {"state": self.status()["state"]}
        started = time.monotonic()
        try:
            status, _ = llama_request("GET", "/health", timeout=10)
            result["health"] = {"httpStatus": status, "latencyMs": round((time.monotonic() - started) * 1000)}
        except (OSError, http.client.HTTPException, ValueError) as error:
            result["health"] = {"error": str(error)[:200]}
            return result
        if status == 200:
            kwarg = self.config.profile["chatTemplate"]["thinkingKwarg"]
            started = time.monotonic()
            try:
                response = self.chat({"model": self.config.model_id, "max_tokens": 1, "temperature": 0,
                                      "chat_template_kwargs": {kwarg: False},
                                      "messages": [{"role": "user", "content": "Reply with OK."}]}, 60)
                result["completion"] = {"latencyMs": round((time.monotonic() - started) * 1000),
                                        "tokens": response.get("usage", {}).get("completion_tokens")}
            except ValueError as error:
                result["completion"] = {"error": str(error)[:300]}
        result["healthy"] = result["health"].get("httpStatus") == 200 and "latencyMs" in result.get("completion", {})
        return result


def _receive_exact(connection: socket.socket, size: int) -> bytes:
    chunks = []
    remaining = size
    while remaining:
        chunk = connection.recv(min(remaining, 1_048_576))
        if not chunk:
            raise ValueError("client closed the request")
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def peer_uid(connection: socket.socket) -> int:
    credentials = connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
    return struct.unpack("3i", credentials)[1]


class BrokerHandler(socketserver.BaseRequestHandler):
    supervisor: Supervisor

    def handle(self) -> None:
        started = time.monotonic()
        action = "unknown"
        try:
            if peer_uid(self.request) not in (self.supervisor.config.caller_uid, 0):
                raise PermissionError("vision broker caller is not authorized")
            size = struct.unpack("!I", _receive_exact(self.request, 4))[0]
            if size < 2 or size > MAX_BROKER_REQUEST:
                raise ValueError("vision broker request size is invalid")
            request = json.loads(_receive_exact(self.request, size))
            if not isinstance(request, dict):
                raise ValueError("vision broker request must be an object")
            action = request.get("action")
            if action == "status":
                result = self.supervisor.status()
                result["gpu"] = gpu_memory()
            elif action == "health":
                result = self.supervisor.health()
            elif action == "chat":
                timeout = BACKGROUND_TIMEOUT if request.get("execution") == "background" else IMMEDIATE_TIMEOUT
                result = self.supervisor.chat(request.get("body"), timeout)
            else:
                raise ValueError("unknown vision broker action")
            response = {"ok": True, "result": result}
            LOGGER.info("broker action=%s ok=true duration_ms=%d", action, round((time.monotonic() - started) * 1000))
        except Exception as error:
            response = {"ok": False, "error": str(error)[:1000]}
            LOGGER.warning("broker action=%s ok=false duration_ms=%d error=%s", action, round((time.monotonic() - started) * 1000), type(error).__name__)
        payload = json.dumps(response, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        if len(payload) > MAX_BROKER_RESPONSE:
            payload = json.dumps({"ok": False, "error": "vision broker response exceeded its size limit"}).encode("utf-8")
        try:
            self.request.sendall(struct.pack("!I", len(payload)) + payload)
        except OSError:
            pass


class BrokerServer(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True
    request_queue_size = 8


class ProxyHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "vantamcpd-vision"
    sys_version = ""
    timeout = 300
    supervisor: Supervisor
    connections = threading.BoundedSemaphore(MAX_PROXY_CONNECTIONS)

    def log_message(self, format: str, *args: Any) -> None:
        return

    def _json(self, status: int, message: str, kind: str = "invalid_request_error") -> None:
        payload = json.dumps({"error": {"code": status, "message": message, "type": kind}}).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(payload)

    def _source_allowed(self) -> bool:
        address = ipaddress.ip_address(self.client_address[0])
        return address.is_loopback or any(address in network for network in self.supervisor.config.allowed)

    def _authorized(self) -> bool:
        header = self.headers.get("Authorization", "")
        token = header[7:].strip() if header[:7].lower() == "bearer " else ""
        return bool(self.supervisor.key) and hmac.compare_digest(token.encode("utf-8"), self.supervisor.key.encode("utf-8"))

    def do_GET(self) -> None:
        self._forward("GET")

    def do_POST(self) -> None:
        self._forward("POST")

    def _forward(self, method: str) -> None:
        started = time.monotonic()
        status = 0
        self.close_connection = True
        path = urlsplit(self.path).path
        try:
            if not self._source_allowed():
                status = 403
                return self._json(403, "source address is not allowed", "permission_error")
            route = ROUTES.get(path)
            if route is None or method not in route[0]:
                status = 404
                return self._json(404, "not found")
            if route[1] and not self._authorized():
                status = 401
                return self._json(401, "Invalid API Key", "authentication_error")
            body = None
            if method == "POST":
                if self.headers.get("Transfer-Encoding"):
                    status = 411
                    return self._json(411, "send the request with Content-Length")
                length = int(self.headers.get("Content-Length") or "-1")
                if length < 0:
                    status = 411
                    return self._json(411, "Content-Length is required")
                if length > MAX_PROXY_BODY:
                    status = 413
                    return self._json(413, f"request body exceeds {MAX_PROXY_BODY // 1_048_576} MiB")
                body = self.rfile.read(length)
            if not self.supervisor.ready():
                status = 503
                return self._json(503, f"vision service is not ready: {self.supervisor.status()['message']}", "unavailable_error")
            if not self.connections.acquire(blocking=False):
                status = 503
                return self._json(503, "vision service is busy; retry shortly", "unavailable_error")
            try:
                status = self._relay(method, path, body)
            finally:
                self.connections.release()
        except (OSError, http.client.HTTPException, ValueError) as error:
            status = status or 502
            try:
                self._json(502, f"vision service upstream error: {type(error).__name__}", "api_error")
            except OSError:
                pass
        finally:
            LOGGER.info("http client=%s method=%s path=%s status=%s duration_ms=%d", self.client_address[0], method, path,
                        status, round((time.monotonic() - started) * 1000))

    def _relay(self, method: str, path: str, body: bytes | None) -> int:
        upstream = UnixHTTPConnection(LLAMA_SOCKET, BACKGROUND_TIMEOUT)
        try:
            headers = {"Authorization": f"Bearer {self.supervisor.key}",
                       "Content-Type": self.headers.get("Content-Type", "application/json"),
                       "Accept": self.headers.get("Accept", "*/*")}
            query = urlsplit(self.path).query
            upstream.request(method, path + (f"?{query}" if query else ""), body, headers)
            response = upstream.getresponse()
            self.send_response(response.status)
            for name, value in response.getheaders():
                if name.lower() not in HOP_BY_HOP:
                    self.send_header(name, value)
            length = response.getheader("Content-Length")
            chunked = length is None
            self.send_header("Transfer-Encoding" if chunked else "Content-Length", "chunked" if chunked else length)
            self.send_header("Connection", "close")
            self.end_headers()
            while True:
                block = response.read1(65536) if chunked else response.read(65536)
                if not block:
                    break
                self.wfile.write(f"{len(block):x}\r\n".encode("ascii") + block + b"\r\n" if chunked else block)
                self.wfile.flush()
            if chunked:
                self.wfile.write(b"0\r\n\r\n")
            return response.status
        finally:
            upstream.close()


class ProxyServer(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 32


def serve_proxy(supervisor: Supervisor, address: str) -> None:
    while not supervisor.stopping.is_set():
        try:
            server = ProxyServer((address, supervisor.config.port), ProxyHandler)
        except OSError as error:
            supervisor.listeners[address] = f"cannot listen: {error.strerror or error}"
            LOGGER.warning("cannot listen on %s:%d: %s; retrying", address, supervisor.config.port, error)
            supervisor.stopping.wait(10)
            continue
        supervisor.listeners[address] = f"http://{address}:{supervisor.config.port}"
        LOGGER.info("listening on http://%s:%d", address, supervisor.config.port)
        threading.Thread(target=lambda: (supervisor.stopping.wait(), server.shutdown()), daemon=True).start()
        server.serve_forever(poll_interval=0.5)
        server.server_close()


def serve_broker(supervisor: Supervisor) -> None:
    try:
        os.unlink(BROKER_SOCKET)
    except FileNotFoundError:
        pass
    server = BrokerServer(BROKER_SOCKET, BrokerHandler)
    os.chown(BROKER_SOCKET, -1, supervisor.config.caller_gid)
    os.chmod(BROKER_SOCKET, 0o660)
    threading.Thread(target=lambda: (supervisor.stopping.wait(), server.shutdown()), daemon=True).start()
    server.serve_forever(poll_interval=0.5)
    server.server_close()


def run_service(config: Config) -> None:
    supervisor = Supervisor(config)
    BrokerHandler.supervisor = supervisor
    ProxyHandler.supervisor = supervisor
    os.makedirs(os.path.join(RUNTIME_DIR, "podman"), mode=0o700, exist_ok=True)

    def stop(_signal: int, _frame: Any) -> None:
        supervisor.stopping.set()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    threads = [threading.Thread(target=serve_broker, args=(supervisor,), daemon=True)]
    threads += [threading.Thread(target=serve_proxy, args=(supervisor, address), daemon=True) for address in config.bind_addresses]
    for thread in threads:
        thread.start()
    supervisor.run()
    supervisor.set_state("stopped", "the service is stopping")
    for thread in threads:
        thread.join(timeout=5)


def run_warmup(config: Config) -> dict[str, Any]:
    supervisor = Supervisor(config)
    supervisor.prepare_secret()
    memory = gpu_memory()
    if memory is None:
        raise RuntimeError("nvidia-smi cannot read the GPU")
    if memory["freeMb"] < config.vram_need:
        raise RuntimeError(f"not enough free VRAM for the warm-up: need about {config.vram_need} MiB, {memory['freeMb']} MiB free")
    process = supervisor.start_container()
    started = time.monotonic()
    try:
        if not supervisor.wait_healthy(process, LOAD_TIMEOUT):
            raise RuntimeError(supervisor.failure_detail(process) if process.poll() is not None else "llama-server did not become healthy")
        load_ms = round((time.monotonic() - started) * 1000)
        result = warmup_requests(config, supervisor.key)
        result.update({"loadMs": load_ms, "residentVramMb": resident_vram(), "gpu": gpu_memory(),
                       "profile": config.profile_id, "contextTokens": config.context, "parallelSlots": config.slots,
                       "measuredAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
        if result["residentVramMb"] is not None and result["residentVramMb"] > config.max_vram:
            raise RuntimeError(f"resident VRAM {result['residentVramMb']} MiB exceeds maxVramMb {config.max_vram}; lower contextTokens")
        return result
    finally:
        supervisor.stop_container(process)
        shutil.rmtree(SECRET_DIR, ignore_errors=True)


def self_test() -> None:
    environment = {"VANTA_VISION_PROFILE": "qwen3.5-9b-q8_0", "VANTA_VISION_CONTEXT": "65536", "VANTA_VISION_SLOTS": "1",
                   "VANTA_VISION_IMAGE_MAX_TOKENS": "4096", "VANTA_VISION_PORT": "8100", "VANTA_VISION_VRAM_NEED_MB": "12680",
                   "VANTA_VISION_MAX_VRAM_MB": "12800", "VANTA_VISION_CALLER_UID": "1000", "VANTA_VISION_CALLER_GID": "1000"}
    argv = container_argv(Config(environment))
    assert "--network=none" in argv and "nvidia.com/gpu=all" in argv and "--api-key-file" in argv and "--no-webui" in argv
    assert argv[argv.index("--host") + 1].endswith(".sock") and "draft-mtp" in argv
    assert all("api-key" not in item or item.startswith(("/run", SECRET_FILE, "--api")) for item in argv)
    assert warmup_image().startswith(b"\x89PNG")


def main() -> None:
    arguments = sys.argv[1:]
    if arguments == ["--self-test"]:
        self_test()
        return
    environ = dict(os.environ)
    if len(arguments) >= 2 and arguments[0] == "--env-file":
        environ.update(load_env_file(arguments[1]))
        arguments = arguments[2:]
    config = Config(environ)
    if arguments == ["--warmup"]:
        print(json.dumps(run_warmup(config), separators=(",", ":")), flush=True)
    elif not arguments:
        run_service(config)
    else:
        raise SystemExit("usage: service.py [--env-file FILE] [--warmup] | --self-test")


if __name__ == "__main__":
    main()
