#!/usr/bin/env python3
"""Shared, side-effect-free logic for the vision-inference module.

The installer, the supervisor (service.py), the MCP adapter (server.py) and the unit tests all use these
functions, so option validation, VRAM sizing, firewall rendering, report rendering and request building
behave the same everywhere.
"""
import base64
import hashlib
import ipaddress
import json
import math
import os
import re
import socket
import sys
import time
from typing import Any

MODULE_ID = "vision-inference"
HERE = os.path.dirname(os.path.realpath(__file__))
PROFILES_FILE = os.path.join(HERE, "profiles.json")

KEY_FILE = "/etc/vantamcpd/vision-inference/api-key"
ENV_FILE = "/etc/vantamcpd/vision-inference.env"
NFT_FILE = "/etc/vantamcpd/vision-inference.nft"
NFT_TABLE = "vantamcpd_vision"
DATA_ROOT = "/var/lib/vantamcpd/vision-inference"
MODEL_ROOT = os.path.join(DATA_ROOT, "models")
WARMUP_FILE = os.path.join(DATA_ROOT, "warmup.json")
REPORT_FILE = "/var/lib/vantamcpd/module-reports/vision-inference/report.json"
GPU_BUDGET_FILE = "/var/lib/vantamcpd/gpu/vision-inference.json"
RUNTIME_DIR = "/run/vantamcpd-vision"
BROKER_SOCKET = os.path.join(RUNTIME_DIR, "vision.sock")

MIN_CONTEXT = 8192
MAX_CONTEXT = 262144
MIN_SLOT_CONTEXT = 8192
CONTEXT_STEP = 4096
VRAM_MARGIN_MB = 256
MAX_REPORT_BYTES = 8192

MAX_IMAGES = 8
MAX_IMAGE_BYTES = 20_000_000
MAX_TOTAL_IMAGE_BYTES = 48_000_000
MAX_SOURCE_PIXELS = 50_000_000
MAX_PROMPT_CHARS = 8000
MAX_SYSTEM_CHARS = 4000
MAX_OUTPUT_TOKENS = 8192
DEFAULT_OUTPUT_TOKENS = 1024
DEFAULT_THINKING_OUTPUT_TOKENS = 4096
PROMPT_TOKEN_RESERVE = 256

OPTION_DEFAULTS = {
    "profile": "qwen3.5-9b-q8_0",
    "contextTokens": 65536,
    "maxVramMb": 12800,
    "listen": "loopback",
    "port": 8100,
    "parallelSlots": 1,
    "thinkingDefault": "off",
    "keepModels": "no",
}

MIME_BY_FORMAT = {"png": "image/png", "jpeg": "image/jpeg", "webp": "image/webp"}


def profile_files(profile: dict[str, Any]) -> list[dict[str, Any]]:
    """Model, projector and optional speculative draft file, each with its repository path."""
    roles = ("model", "projector", "draft")
    return [{"role": role, "remotePath": profile[role].get("remotePath", profile[role]["name"]), **profile[role]}
            for role in roles if role in profile]


def load_profiles(path: str = PROFILES_FILE) -> dict[str, Any]:
    with open(path, encoding="utf-8") as handle:
        catalog = json.load(handle)
    if not isinstance(catalog, dict) or not isinstance(catalog.get("profiles"), dict) or not isinstance(catalog.get("image"), dict):
        raise ValueError("profiles.json is malformed")
    if not re.fullmatch(r"[a-z0-9./-]+@sha256:[0-9a-f]{64}", catalog["image"].get("reference", "")):
        raise ValueError("the container image must be pinned by digest")
    for name, profile in catalog["profiles"].items():
        if not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,63}", name):
            raise ValueError(f"profile name {name!r} is invalid")
        if not re.fullmatch(r"[0-9a-f]{40}", profile.get("revision", "")):
            raise ValueError(f"profile {name} must pin a commit revision")
        if "model" not in profile or "projector" not in profile:
            raise ValueError(f"profile {name} needs a model and a projector")
        for item in profile_files(profile):
            if (not re.fullmatch(r"[A-Za-z0-9._-]+\.gguf", item.get("name", ""))
                    or not re.fullmatch(r"(?:[A-Za-z0-9._-]+/)?[A-Za-z0-9._-]+\.gguf", item["remotePath"])
                    or type(item.get("bytes")) is not int or item["bytes"] <= 0
                    or not re.fullmatch(r"[0-9a-f]{64}", item.get("sha256", ""))):
                raise ValueError(f"profile {name} {item['role']} must pin a name, size and SHA-256")
    return catalog


def _integer(raw: Any, name: str, minimum: int, maximum: int) -> int:
    try:
        value = int(str(raw).strip(), 10)
    except ValueError as error:
        raise ValueError(f"{name} must be an integer") from error
    if not minimum <= value <= maximum:
        raise ValueError(f"{name} must be from {minimum} to {maximum}")
    return value


def parse_sources(raw: Any) -> list[str]:
    """Normalize allowedSources: up to eight IPv4 networks in strict CIDR form, none of them /0."""
    if raw in (None, "", []):
        return []
    values = json.loads(raw) if isinstance(raw, str) else raw
    if not isinstance(values, list) or not 1 <= len(values) <= 8:
        raise ValueError("allowedSources must list 1 to 8 IPv4 CIDRs")
    networks = []
    for value in values:
        if not isinstance(value, str) or not re.fullmatch(r"\d{1,3}(?:\.\d{1,3}){3}/\d{1,2}", value):
            raise ValueError(f"allowedSources entry {value!r} must be an IPv4 CIDR such as 192.168.42.14/32")
        try:
            network = ipaddress.IPv4Network(value, strict=True)
        except ValueError as error:
            raise ValueError(f"allowedSources entry {value} is not a valid network address: {error}") from error
        if network.prefixlen == 0:
            raise ValueError("allowedSources must not contain 0.0.0.0/0; list the gateway hosts instead")
        if str(network) not in networks:
            networks.append(str(network))
    return networks


def vram_estimate(profile: dict[str, Any], context: int, slots: int) -> int:
    vram = profile["vram"]
    return math.ceil(vram["baseMb"] + vram["kvMbPer1kTokens"] * context / 1024 + vram["slotMb"] * (slots - 1) + VRAM_MARGIN_MB)


def fit_context(profile: dict[str, Any], requested: int, slots: int, max_vram_mb: int) -> dict[str, Any]:
    """Return the largest context up to the request that fits maxVramMb, stepping down by 4K, or refuse."""
    minimum = max(MIN_CONTEXT, MIN_SLOT_CONTEXT * slots)
    if requested < minimum:
        raise ValueError(f"contextTokens must be at least {minimum} so each of the {slots} slots holds {MIN_SLOT_CONTEXT} tokens")
    context = requested - requested % 1024
    while context >= minimum:
        estimate = vram_estimate(profile, context, slots)
        if estimate <= max_vram_mb:
            return {"contextTokens": context, "requestedContextTokens": requested, "derived": context != requested,
                    "vramEstimateMb": estimate}
        context = (context - 1) // CONTEXT_STEP * CONTEXT_STEP
    floor = vram_estimate(profile, minimum, slots)
    raise ValueError(f"profile needs about {floor} MiB of VRAM even at {minimum} context tokens, above maxVramMb {max_vram_mb}; "
                     "raise maxVramMb, lower parallelSlots, or choose a smaller profile")


def validate_options(raw: dict[str, Any], catalog: dict[str, Any], gpu_total_mb: int | None = None) -> dict[str, Any]:
    """Validate the installer's VANTA_MODULE_OPTION_* values, including the cross-field rules the manifest cannot express."""
    value = {**OPTION_DEFAULTS, **{key: item for key, item in raw.items() if item not in (None, "")}}
    if value["profile"] not in catalog["profiles"]:
        raise ValueError(f"profile must be one of: {', '.join(catalog['profiles'])}")
    requested = _integer(value["contextTokens"], "contextTokens", MIN_CONTEXT, MAX_CONTEXT)
    max_vram = _integer(value["maxVramMb"], "maxVramMb", 4096, 81920)
    port = _integer(value["port"], "port", 1024, 65535)
    slots = _integer(value["parallelSlots"], "parallelSlots", 1, 4)
    if value["listen"] not in ("loopback", "lan"):
        raise ValueError("listen must be loopback or lan")
    if value["thinkingDefault"] not in ("off", "on"):
        raise ValueError("thinkingDefault must be off or on")
    if value["keepModels"] not in ("no", "yes"):
        raise ValueError("keepModels must be no or yes")
    sources = parse_sources(raw.get("allowedSources"))
    if value["listen"] == "lan" and not sources:
        raise ValueError("listen: lan requires allowedSources, for example [\"192.168.42.14/32\"]")
    if gpu_total_mb is not None and max_vram > gpu_total_mb:
        raise ValueError(f"maxVramMb {max_vram} exceeds the GPU's {gpu_total_mb} MiB")
    profile = catalog["profiles"][value["profile"]]
    fitted = fit_context(profile, requested, slots, max_vram)
    image_tokens = profile["image"]["maxTokens"]
    if fitted["contextTokens"] // slots < image_tokens + PROMPT_TOKEN_RESERVE + DEFAULT_OUTPUT_TOKENS:
        raise ValueError("each slot must hold at least one full-size image and a default answer; lower parallelSlots")
    return {
        "profile": value["profile"], "modelId": value["profile"], "contextTokens": fitted["contextTokens"],
        "requestedContextTokens": requested, "contextDerived": fitted["derived"], "vramEstimateMb": fitted["vramEstimateMb"],
        "maxVramMb": max_vram, "listen": value["listen"], "port": port,
        "allowedSources": sources if value["listen"] == "lan" else [], "parallelSlots": slots,
        "thinkingDefault": value["thinkingDefault"], "keepModels": value["keepModels"], "imageMaxTokens": image_tokens,
    }


def options_from_environment(environ: dict[str, str] = os.environ) -> dict[str, Any]:
    names = {"profile": "PROFILE", "contextTokens": "CONTEXT_TOKENS", "maxVramMb": "MAX_VRAM_MB", "listen": "LISTEN",
             "port": "PORT", "allowedSources": "ALLOWED_SOURCES", "parallelSlots": "PARALLEL_SLOTS",
             "thinkingDefault": "THINKING_DEFAULT", "keepModels": "KEEP_MODELS"}
    return {option: environ.get(f"VANTA_MODULE_OPTION_{suffix}") for option, suffix in names.items()}


def primary_ipv4() -> str:
    """The source address the kernel would use for the default route; a UDP connect sends no packets."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
        try:
            probe.connect(("192.0.2.1", 9))
        except OSError as error:
            raise ValueError("cannot determine the node's primary LAN address; check its default route") from error
        address = probe.getsockname()[0]
    if ipaddress.IPv4Address(address).is_loopback or address == "0.0.0.0":
        raise ValueError("the node's primary address is not a LAN address")
    return address


def endpoint(options: dict[str, Any], lan_address: str | None) -> str:
    host = lan_address if options["listen"] == "lan" and lan_address else "127.0.0.1"
    return f"http://{host}:{options['port']}/v1"


def render_env(options: dict[str, Any], lan_address: str | None, caller_uid: int, caller_gid: int) -> str:
    entries = {
        "VANTA_VISION_PROFILE": options["profile"],
        "VANTA_VISION_MODEL_ID": options["modelId"],
        "VANTA_VISION_CONTEXT": options["contextTokens"],
        "VANTA_VISION_SLOTS": options["parallelSlots"],
        "VANTA_VISION_IMAGE_MAX_TOKENS": options["imageMaxTokens"],
        "VANTA_VISION_THINKING": options["thinkingDefault"],
        "VANTA_VISION_LISTEN": options["listen"],
        "VANTA_VISION_PORT": options["port"],
        "VANTA_VISION_LAN_ADDRESS": lan_address if options["listen"] == "lan" else "",
        "VANTA_VISION_ALLOWED_SOURCES": ",".join(options["allowedSources"]),
        "VANTA_VISION_VRAM_NEED_MB": options["vramEstimateMb"],
        "VANTA_VISION_MAX_VRAM_MB": options["maxVramMb"],
        "VANTA_VISION_CALLER_UID": caller_uid,
        "VANTA_VISION_CALLER_GID": caller_gid,
    }
    lines = ["# Generated by the VantaMCPd vision-inference installer. Contains no secrets."]
    for key, item in entries.items():
        text = str(item)
        if not re.fullmatch(r"[A-Za-z0-9._,:/-]*", text):
            raise ValueError(f"{key} contains unsupported characters")
        lines.append(f"{key}={text}")
    return "\n".join(lines) + "\n"


def render_nft(port: int, sources: list[str]) -> str:
    """Atomically replace the module's own table: allow listed IPv4 sources and loopback, drop everything else."""
    if not 1024 <= port <= 65535:
        raise ValueError("port is out of range")
    networks = parse_sources(sources)
    if not networks:
        raise ValueError("the LAN listener needs at least one allowed source")
    return "\n".join([
        "# Generated by the VantaMCPd vision-inference installer; uninstall deletes this table.",
        f"table inet {NFT_TABLE}",
        f"delete table inet {NFT_TABLE}",
        f"table inet {NFT_TABLE} {{",
        "\tset allowed_v4 {",
        "\t\ttype ipv4_addr",
        "\t\tflags interval",
        f"\t\telements = {{ {', '.join(networks)} }}",
        "\t}",
        "",
        "\tchain input {",
        "\t\ttype filter hook input priority filter - 5; policy accept;",
        f"\t\tiifname \"lo\" tcp dport {port} accept",
        f"\t\tip saddr @allowed_v4 tcp dport {port} accept",
        f"\t\ttcp dport {port} counter drop",
        "\t}",
        "}",
        "",
    ])


def key_fingerprint(key: str) -> str:
    return "sha256:" + hashlib.sha256(key.strip().encode("utf-8")).hexdigest()[:16]


def read_key(path: str = KEY_FILE) -> str:
    with open(path, encoding="utf-8") as handle:
        key = handle.read(256).strip()
    if not re.fullmatch(r"[0-9a-f]{64}", key):
        raise ValueError("the API key file is malformed")
    return key


def render_report(status: dict[str, Any], now: float | None = None) -> dict[str, Any]:
    """Dashboard report: at most eight short summary labels and bounded details, never the key itself."""
    warmup = status.get("warmup") or {}
    vram = status.get("residentVramMb")
    summary = {
        "profile": str(status.get("profile", "unknown")),
        "endpoint": str(status.get("endpoint", "unknown")),
        "listen": status.get("listen", "loopback") + (f" from {', '.join(status['allowedSources'])}" if status.get("allowedSources") else ""),
        "context": f"{status.get('contextTokens')} tokens, {status.get('parallelSlots')} slot(s)",
        "vram": f"{vram} MiB resident" if vram is not None else f"about {status.get('vramEstimateMb')} MiB expected",
        "warm-up": (f"{warmup['decodeTokensPerSecond']} tok/s decode, {warmup['promptTokensPerSecond']} tok/s prompt"
                    if warmup.get("decodeTokensPerSecond") else "not measured"),
        "key": str(status.get("keyFingerprint", "missing")),
        "image": str(status.get("image", "unknown")).rsplit("@", 1)[-1][:23],
    }
    report = {
        "schemaVersion": 1,
        "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now if now is not None else time.time())),
        "summary": {key: value[:300] for key, value in summary.items()},
        "details": {key: status.get(key) for key in ("state", "message", "modelId", "residentVramMb", "vramEstimateMb",
                                                      "maxVramMb", "image", "restarts") if status.get(key) is not None},
    }
    if warmup:
        report["details"]["warmup"] = {key: warmup.get(key) for key in ("decodeTokensPerSecond", "promptTokensPerSecond",
                                                                       "timeToFirstTokenMs", "residentVramMb", "measuredAt")}
    if len(json.dumps(report, separators=(",", ":")).encode("utf-8")) > MAX_REPORT_BYTES:
        report.pop("details")
    return report


def image_info(data: bytes) -> dict[str, Any]:
    """Identify PNG, JPEG or WebP and read its dimensions from the header without decoding pixels."""
    if data.startswith(b"\x89PNG\r\n\x1a\n") and len(data) >= 24 and data[12:16] == b"IHDR":
        width, height = int.from_bytes(data[16:20], "big"), int.from_bytes(data[20:24], "big")
        kind = "png"
    elif data.startswith(b"\xff\xd8\xff"):
        kind, width, height = "jpeg", 0, 0
        offset = 2
        while offset + 9 < len(data):
            if data[offset] != 0xFF:
                raise ValueError("JPEG header is malformed")
            marker = data[offset + 1]
            if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7 or marker == 0xFF:
                offset += 1 if marker == 0xFF else 2
                continue
            length = int.from_bytes(data[offset + 2:offset + 4], "big")
            if length < 2:
                raise ValueError("JPEG header is malformed")
            if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
                height, width = int.from_bytes(data[offset + 5:offset + 7], "big"), int.from_bytes(data[offset + 7:offset + 9], "big")
                break
            offset += 2 + length
    elif data.startswith(b"RIFF") and data[8:12] == b"WEBP" and len(data) >= 30:
        kind = "webp"
        chunk = data[12:16]
        if chunk == b"VP8X":
            width, height = 1 + int.from_bytes(data[24:27], "little"), 1 + int.from_bytes(data[27:30], "little")
        elif chunk == b"VP8L" and data[20] == 0x2F:
            bits = int.from_bytes(data[21:25], "little")
            width, height = (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
        elif chunk == b"VP8 " and data[23:26] == b"\x9d\x01\x2a":
            width, height = int.from_bytes(data[26:28], "little") & 0x3FFF, int.from_bytes(data[28:30], "little") & 0x3FFF
        else:
            raise ValueError("WebP header is malformed")
    else:
        raise ValueError("input must be a PNG, JPEG, or WebP image")
    if width <= 0 or height <= 0:
        raise ValueError(f"{kind.upper()} dimensions could not be read")
    return {"format": kind, "mimeType": MIME_BY_FORMAT[kind], "width": width, "height": height}


def downscale_plan(width: int, height: int, max_tokens: int, pixels_per_token: int) -> dict[str, Any]:
    """Predict whether llama.cpp shrinks an image to its per-image token cap, and to roughly what size."""
    if width * height > MAX_SOURCE_PIXELS:
        raise ValueError(f"image is {width}x{height}; the limit is {MAX_SOURCE_PIXELS // 1_000_000} megapixels")
    side = math.isqrt(pixels_per_token)
    tokens = math.ceil(width / side) * math.ceil(height / side)
    if tokens <= max_tokens:
        return {"width": width, "height": height, "estimatedTokens": tokens, "downscaled": False}
    scale = math.sqrt(max_tokens * pixels_per_token / (width * height))
    return {"width": width, "height": height, "estimatedTokens": max_tokens, "downscaled": True,
            "downscaledTo": [max(1, int(width * scale)), max(1, int(height * scale))]}


def build_chat_request(images: list[bytes], prompt: str, *, model_id: str, profile: dict[str, Any], slot_context: int,
                       image_max_tokens: int, system: str | None = None, max_tokens: int | None = None,
                       temperature: float | None = None, thinking: bool | None = None,
                       thinking_default: bool = False) -> tuple[dict[str, Any], dict[str, Any]]:
    """Build one OpenAI chat request with base64 data URLs, enforcing every input bound before it reaches the model."""
    if not 1 <= len(images) <= MAX_IMAGES:
        raise ValueError(f"provide 1 to {MAX_IMAGES} images")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > MAX_PROMPT_CHARS:
        raise ValueError(f"prompt must be 1 to {MAX_PROMPT_CHARS} characters")
    if system is not None and (not isinstance(system, str) or len(system) > MAX_SYSTEM_CHARS):
        raise ValueError(f"system must be at most {MAX_SYSTEM_CHARS} characters")
    reasoning = thinking_default if thinking is None else thinking
    output_tokens = max_tokens if max_tokens is not None else (DEFAULT_THINKING_OUTPUT_TOKENS if reasoning else DEFAULT_OUTPUT_TOKENS)
    if type(output_tokens) is not int or not 1 <= output_tokens <= MAX_OUTPUT_TOKENS:
        raise ValueError(f"maxTokens must be from 1 to {MAX_OUTPUT_TOKENS}")
    if temperature is not None and (type(temperature) not in (int, float) or not 0 <= temperature <= 2):
        raise ValueError("temperature must be from 0 to 2")
    total = sum(len(image) for image in images)
    if total > MAX_TOTAL_IMAGE_BYTES:
        raise ValueError(f"images total {total} bytes; the limit is {MAX_TOTAL_IMAGE_BYTES}")
    content: list[dict[str, Any]] = []
    plans = []
    for index, data in enumerate(images):
        if len(data) > MAX_IMAGE_BYTES:
            raise ValueError(f"image {index + 1} exceeds the {MAX_IMAGE_BYTES // 1_000_000} MB per-image limit")
        info = image_info(data)
        plan = downscale_plan(info["width"], info["height"], image_max_tokens, profile["image"]["pixelsPerToken"])
        plans.append({"format": info["format"], "bytes": len(data), **plan})
        content.append({"type": "image_url", "image_url": {"url": f"data:{info['mimeType']};base64,{base64.b64encode(data).decode('ascii')}"}})
    content.append({"type": "text", "text": prompt})
    # Characters over-estimate tokens for English and code, which keeps the budget check conservative.
    needed = sum(plan["estimatedTokens"] for plan in plans) + len(prompt) + len(system or "") + output_tokens + PROMPT_TOKEN_RESERVE
    if needed > slot_context:
        raise ValueError(f"the request needs about {needed} tokens but each slot holds {slot_context}; use fewer or smaller "
                         "images, a shorter prompt, a lower maxTokens, or install with a larger contextTokens")
    messages: list[dict[str, Any]] = []
    if system:
        messages.append({"role": "system", "content": system})
    messages.append({"role": "user", "content": content})
    body: dict[str, Any] = {"model": model_id, "messages": messages, "max_tokens": output_tokens, "stream": False,
                            "chat_template_kwargs": {profile["chatTemplate"]["thinkingKwarg"]: bool(reasoning)}}
    if temperature is not None:
        body["temperature"] = float(temperature)
    return body, {"images": plans, "estimatedPromptTokens": needed - output_tokens, "maxTokens": output_tokens,
                  "thinking": bool(reasoning), "downscaled": sum(1 for plan in plans if plan["downscaled"])}


def self_test() -> None:
    catalog = load_profiles()
    profile = catalog["profiles"]["qwen3.5-9b-q8_0"]
    options = validate_options({"listen": "lan", "allowedSources": '["192.168.42.14/32"]'}, catalog, 16376)
    assert options["contextTokens"] == 65536 and options["allowedSources"] == ["192.168.42.14/32"]
    assert fit_context(profile, 65536, 1, 11000)["derived"] is True
    assert "192.168.42.14/32" in render_nft(8100, ["192.168.42.14/32"])
    assert key_fingerprint("a" * 64).startswith("sha256:")
    png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + (1920).to_bytes(4, "big") + (1080).to_bytes(4, "big")
    assert image_info(png)["width"] == 1920
    body, plan = build_chat_request([png], "Describe.", model_id="m", profile=profile, slot_context=65536, image_max_tokens=4096)
    assert body["messages"][0]["content"][0]["image_url"]["url"].startswith("data:image/png;base64,") and plan["downscaled"] == 0


def main() -> None:
    arguments = sys.argv[1:]
    if arguments == ["--self-test"]:
        self_test()
    elif arguments[:1] == ["--validate"] and len(arguments) == 2:
        gpu_total = int(arguments[1]) if arguments[1].isdigit() else None
        print(json.dumps(validate_options(options_from_environment(), load_profiles(), gpu_total), separators=(",", ":")))
    elif arguments[:1] == ["--field"] and len(arguments) == 3:
        with open(arguments[1], encoding="utf-8") as handle:
            value = json.load(handle)
        for part in arguments[2].split("."):
            value = value[part]
        print(value if not isinstance(value, (list, dict, bool)) else json.dumps(value))
    elif arguments == ["--lan-address"]:
        print(primary_ipv4())
    elif arguments[:1] == ["--render-env"] and len(arguments) == 5:
        with open(arguments[1], encoding="utf-8") as handle:
            options = json.load(handle)
        sys.stdout.write(render_env(options, arguments[2] or None, int(arguments[3]), int(arguments[4])))
    elif arguments[:1] == ["--render-nft"] and len(arguments) == 2:
        with open(arguments[1], encoding="utf-8") as handle:
            options = json.load(handle)
        sys.stdout.write(render_nft(options["port"], options["allowedSources"]))
    elif arguments[:1] == ["--fingerprint"] and len(arguments) == 2:
        print(key_fingerprint(read_key(arguments[1])))
    else:
        raise SystemExit("usage: vision_common.py --self-test | --validate GPU_TOTAL_MB | --field FILE KEY | --lan-address | "
                         "--render-env FILE LAN_ADDRESS UID GID | --render-nft FILE | --fingerprint KEY_FILE")


if __name__ == "__main__":
    try:
        main()
    except ValueError as error:
        print(f"vision-inference: {error}", file=sys.stderr)
        raise SystemExit(2) from error
