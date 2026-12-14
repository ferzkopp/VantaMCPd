#!/usr/bin/env python3
"""Download a pinned model profile from Hugging Face with resume, size checks and SHA-256 verification.

Run by install.sh as root. Files land in MODEL_ROOT/<profile>/ only after their hash matches the pin; partial
downloads stay as <name>.part so an interrupted install job resumes them. A small stamp records verified
files by size, inode and mtime, so a reinstall does not hash ten gigabytes again.
"""
import hashlib
import json
import os
import shutil
import sys
import time
import urllib.error
import urllib.request
from typing import Any

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))

from vision_common import MODEL_ROOT, load_profiles, profile_files

CHUNK = 4 * 1024 * 1024
ATTEMPTS = 6
STAMP = ".verified.json"
USER_AGENT = "VantaMCPd-vision-inference/0.1"


def progress(current: int, total: int, message: str) -> None:
    print("VANTA_PROGRESS " + json.dumps({"phase": "models", "current": current, "total": total, "unit": "bytes",
                                          "message": message[:200]}), flush=True)


def file_url(profile: dict[str, Any], remote_path: str) -> str:
    return f"https://huggingface.co/{profile['repository']}/resolve/{profile['revision']}/{remote_path}"


def sha256_file(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(CHUNK), b""):
            digest.update(block)
    return digest.hexdigest()


def identity(path: str) -> list[int]:
    info = os.stat(path)
    return [info.st_size, info.st_ino, info.st_mtime_ns]


def read_stamp(directory: str) -> dict[str, Any]:
    try:
        with open(os.path.join(directory, STAMP), encoding="utf-8") as handle:
            value = json.load(handle)
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def write_stamp(directory: str, stamp: dict[str, Any]) -> None:
    temporary = os.path.join(directory, STAMP + ".tmp")
    with open(temporary, "w", encoding="utf-8") as handle:
        json.dump(stamp, handle, sort_keys=True)
    os.chmod(temporary, 0o644)
    os.replace(temporary, os.path.join(directory, STAMP))


def download(url: str, part: str, expected: int, done_before: int, grand_total: int, name: str) -> None:
    """Append to part until it reaches expected bytes, resuming with HTTP Range after interruptions."""
    for attempt in range(1, ATTEMPTS + 1):
        have = os.path.getsize(part) if os.path.exists(part) else 0
        if have > expected:
            os.unlink(part)
            have = 0
        if have == expected:
            return
        request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, **({"Range": f"bytes={have}-"} if have else {})})
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                if have and response.status != 206:
                    have = 0
                mode = "ab" if have else "wb"
                with open(part, mode) as output:
                    last = time.monotonic()
                    while True:
                        block = response.read(CHUNK)
                        if not block:
                            break
                        output.write(block)
                        have += len(block)
                        if have > expected:
                            raise ValueError(f"{name} is larger than its pinned size of {expected} bytes")
                        if time.monotonic() - last >= 5:
                            last = time.monotonic()
                            progress(done_before + have, grand_total, f"Downloading {name} ({have // 1_048_576} of {expected // 1_048_576} MiB)")
            if have == expected:
                return
        except (urllib.error.URLError, OSError, TimeoutError) as error:
            if attempt == ATTEMPTS:
                raise RuntimeError(f"downloading {name} failed after {ATTEMPTS} attempts: {error}") from error
            time.sleep(min(60, 5 * attempt))
    raise RuntimeError(f"downloading {name} stopped at {os.path.getsize(part)} of {expected} bytes")


def ensure_profile(profile_id: str, root: str = MODEL_ROOT) -> dict[str, Any]:
    catalog = load_profiles()
    profile = catalog["profiles"][profile_id]
    directory = os.path.join(root, profile_id)
    os.makedirs(directory, mode=0o755, exist_ok=True)
    os.chmod(directory, 0o755)
    stamp = read_stamp(directory)
    files = profile_files(profile)
    grand_total = sum(item["bytes"] for item in files)
    done = 0
    for item in files:
        target = os.path.join(directory, item["name"])
        part = target + ".part"
        if os.path.islink(target) or (os.path.exists(target) and not os.path.isfile(target)):
            raise RuntimeError(f"{target} is not a regular file")
        if os.path.isfile(target):
            recorded = stamp.get(item["name"])
            if recorded == {"sha256": item["sha256"], "identity": identity(target)}:
                done += item["bytes"]
                continue
            if os.path.getsize(target) == item["bytes"]:
                progress(done, grand_total, f"Verifying the existing {item['name']}")
                if sha256_file(target) == item["sha256"]:
                    stamp[item["name"]] = {"sha256": item["sha256"], "identity": identity(target)}
                    write_stamp(directory, stamp)
                    done += item["bytes"]
                    continue
            os.unlink(target)
        free = shutil.disk_usage(directory).free
        remaining = item["bytes"] - (os.path.getsize(part) if os.path.exists(part) else 0)
        if free < remaining + 1_073_741_824:
            raise RuntimeError(f"{item['name']} needs {remaining // 1_048_576} MiB more but only {free // 1_048_576} MiB is free")
        download(file_url(profile, item["remotePath"]), part, item["bytes"], done, grand_total, item["name"])
        progress(done + item["bytes"], grand_total, f"Verifying {item['name']}")
        actual = sha256_file(part)
        if actual != item["sha256"]:
            os.unlink(part)
            raise RuntimeError(f"{item['name']} SHA-256 is {actual}, expected {item['sha256']}; the partial file was removed")
        os.chmod(part, 0o644)
        os.replace(part, target)
        stamp[item["name"]] = {"sha256": item["sha256"], "identity": identity(target)}
        write_stamp(directory, stamp)
        done += item["bytes"]
    for entry in os.listdir(directory):
        if entry not in {item["name"] for item in files} | {STAMP}:
            path = os.path.join(directory, entry)
            if os.path.isfile(path) or os.path.islink(path):
                os.unlink(path)
    return {"profile": profile_id, "directory": directory, "bytes": grand_total}


def prune(keep: str, root: str = MODEL_ROOT) -> list[str]:
    """Remove every other profile directory so a profile switch leaves no stale weights behind."""
    removed = []
    if not os.path.isdir(root):
        return removed
    for entry in sorted(os.listdir(root)):
        path = os.path.join(root, entry)
        if entry != keep and os.path.isdir(path) and not os.path.islink(path):
            shutil.rmtree(path)
            removed.append(entry)
    return removed


def missing_bytes(profile_id: str, root: str = MODEL_ROOT) -> int:
    """Bytes still to download for a profile, counting resumable partial files."""
    profile = load_profiles()["profiles"][profile_id]
    total = 0
    for item in profile_files(profile):
        target = os.path.join(root, profile_id, item["name"])
        if os.path.isfile(target) and os.path.getsize(target) == item["bytes"]:
            continue
        part = target + ".part"
        total += item["bytes"] - (min(os.path.getsize(part), item["bytes"]) if os.path.isfile(part) else 0)
    return total


def main() -> None:
    arguments = sys.argv[1:]
    if arguments == ["--self-test"]:
        assert file_url({"repository": "a/b", "revision": "0" * 40}, "m.gguf") == f"https://huggingface.co/a/b/resolve/{'0' * 40}/m.gguf"
        return
    if len(arguments) == 2 and arguments[0] == "--ensure":
        print(json.dumps(ensure_profile(arguments[1])), flush=True)
    elif len(arguments) == 2 and arguments[0] == "--prune":
        print(json.dumps({"removed": prune(arguments[1])}), flush=True)
    elif len(arguments) == 2 and arguments[0] == "--missing-bytes":
        print(missing_bytes(arguments[1]))
    else:
        raise SystemExit("usage: fetch.py --ensure PROFILE | --prune KEEP_PROFILE | --missing-bytes PROFILE | --self-test")


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, ValueError, KeyError) as error:
        print(f"vision-inference: {error}", file=sys.stderr)
        raise SystemExit(1) from error
