"""Package the Android ARM64 headless Executor as a single host installer."""

import argparse
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import re
import tarfile
import tempfile
import tomllib
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "packaging/android-host"
TARGET = ROOT / "target"
INSTALL_ROOT = "/data/pixels-agent-bridge"
OUTPUT = TARGET / "packages/pixels-agent-bridge-android-arm64-setup.sh"
PEM_CHAIN = re.compile(
    rb"(?:\s*-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+"
    rb"-----END CERTIFICATE-----\s*)+"
)


def valid_url(value: object, scheme: str) -> bool:
    if not isinstance(value, str) or any(char.isspace() for char in value):
        return False
    url = urlsplit(value)
    return url.scheme == scheme and bool(url.hostname) and url.username is None and not url.fragment


def bundled_defaults(path: Path) -> dict[str, bytes]:
    defaults = tomllib.loads(path.read_text(encoding="utf-8-sig"))
    control = defaults.get("control_url")
    relays = defaults.get("relay_urls")
    if not valid_url(control, "wss") or not isinstance(relays, list) or not relays or not all(
        valid_url(relay, "https") for relay in relays
    ):
        raise ValueError("A WSS control URL and HTTPS Relay URLs are required")
    config = [f"control_url = {json.dumps(control)}", f"relay_urls = {json.dumps(relays)}"]
    files = {}
    if (certificate := defaults.get("relay_ca_cert")) is not None:
        pem = (path.parent / certificate).read_bytes()
        if len(pem) > 1024 * 1024 or not PEM_CHAIN.fullmatch(pem):
            raise ValueError("The Relay CA bundle must contain only public PEM certificates")
        files["relay-ca.pem"] = pem
        config.append(f'relay_ca_cert = "{INSTALL_ROOT}/relay-ca.pem"')
    config.extend(("[executor]", f'data_dir = "{INSTALL_ROOT}/state"'))
    files["client-defaults.toml"] = ("\n".join(config) + "\n").encode("utf-8")
    return files


def normalized_script(name: str) -> bytes:
    return (SOURCE / name).read_bytes().replace(b"\r\n", b"\n")


def package(defaults: Path) -> Path:
    binary = (TARGET / "aarch64-linux-android/release/pab-executor").read_bytes()
    if not (
        binary[:6] == b"\x7fELF\x02\x01"
        and binary[18:20] == b"\xb7\x00"
        and b"/system/bin/linker64\x00" in binary[:4096]
    ):
        raise ValueError("Expected an Android ARM64 ELF Executor")
    files = bundled_defaults(defaults)
    files["pab-executor"] = binary
    files["run-executor.sh"] = normalized_script("run-executor.sh")

    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode="w:gz", compresslevel=5) as payload:
        for name, contents in files.items():
            entry = tarfile.TarInfo(name)
            entry.mode = 0o700 if name in {"pab-executor", "run-executor.sh"} else 0o600
            entry.size = len(contents)
            payload.addfile(entry, io.BytesIO(contents))

    digest = hashlib.sha256(archive.getbuffer()).hexdigest().encode("ascii")
    header = normalized_script("install.sh").replace(b"__PAB_PAYLOAD_SHA256__", digest)
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="android-package-", dir=OUTPUT.parent) as directory:
        candidate = Path(directory) / OUTPUT.name
        with candidate.open("wb") as output:
            output.write(header.rstrip(b"\n") + b"\n__PAB_ARCHIVE__\n")
            archive.seek(0)
            base64.encode(archive, output)
        candidate.replace(OUTPUT)
    return OUTPUT


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--defaults", type=Path, default=os.environ.get(
        "PAB_CLIENT_DEFAULTS_FILE", ROOT / ".env/client-defaults.toml"
    ))
    args = parser.parse_args()
    try:
        output = package(args.defaults)
    except (OSError, ValueError, TypeError) as error:
        parser.exit(1, f"Android installer packaging failed: {error}\n")
    print(output)


if __name__ == "__main__":
    main()
