#!/usr/bin/env python3
"""Load current release settings, deployment receipts, and secret values immediately before startup."""
import hashlib
import json
import os
import re
import subprocess
from pathlib import Path
from urllib.parse import urlsplit


def aws_json(*args):
    return json.loads(subprocess.check_output(["aws", *args, "--output", "json"], text=True))


def secret(secret_id, region):
    value = aws_json("secretsmanager", "get-secret-value", "--secret-id", secret_id, "--region", region)["SecretString"].strip()
    if not value:
        raise ValueError("A required relayer secret is empty")
    return value


def variable(name, region):
    value = aws_json("ssm", "get-parameter", "--name", name, "--region", region)["Parameter"]["Value"].strip()
    if not value:
        raise ValueError("A required relayer variable is empty")
    return value


def env_line(name, value):
    if not value or any(char in value for char in "\r\n\x00"):
        raise ValueError("An invalid value was supplied for " + name)
    return name + "=" + value + "\n"


def receipt(bucket, prefix, ref, region):
    path, digest = ref["path"], ref["sha256"]
    if not path.startswith(prefix + "deployments/") or not re.fullmatch(r"[A-Za-z0-9/._-]+", path) or ".." in path:
        raise ValueError("Invalid receipt path")
    if not re.fullmatch(r"[0-9a-f]{64}", digest) or not path.endswith("/" + digest + ".json"):
        raise ValueError("Receipt path is not content addressed")
    body = subprocess.check_output(["aws", "s3", "cp", "s3://" + bucket + "/" + path, "-", "--region", region])
    if hashlib.sha256(body).hexdigest() != digest:
        raise ValueError("Receipt SHA-256 differs from its reference: " + path)
    return body


def atomic_write(path, value, mode=0o600):
    temporary = path.with_suffix(".tmp")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    with os.fdopen(fd, "w") as stream:
        stream.write(value)
    os.replace(temporary, path)


bootstrap = json.loads(Path("/etc/oxide/relayer-bootstrap.json").read_text())
region = bootstrap["region"]
release = json.loads(
    aws_json("ssm", "get-parameter", "--name", bootstrap["release_parameter"], "--region", region)["Parameter"]["Value"]
)
if not re.fullmatch(r"[^/]+\.amazonaws\.com/[^@]+@sha256:[0-9a-f]{64}", release["image_uri"]):
    raise ValueError("Release image must be an ECR image pinned by SHA-256 digest")
if not re.fullmatch(r"0x[0-9a-fA-F]{40}", release["portal_address"]):
    raise ValueError("Invalid Portal address")
if not re.fullmatch(r"[a-z0-9][a-z0-9.-]{2,62}", release["catalog_bucket"]):
    raise ValueError("Invalid catalog bucket")
prefix = release["catalog_prefix"]
if not re.fullmatch(r"[A-Za-z0-9/._-]+/", prefix) or ".." in prefix:
    raise ValueError("Invalid catalog prefix")
receipts = {name: receipt(release["catalog_bucket"], prefix, release["receipts"][name], region)
            for name in ("bridge", "channel", "fleet")}
if json.loads(receipts["bridge"])["portal"].lower() != release["portal_address"].lower():
    raise ValueError("Bridge receipt Portal differs from the release Portal")
manifest_url = release.get("manifest_url")
if manifest_url is not None:
    parts = urlsplit(manifest_url)
    if parts.scheme != "https" or not parts.hostname or parts.username or parts.password:
        raise ValueError("Deployment manifest must use credential-free HTTPS")
if not os.path.ismount("/var/lib/oxide-relayer"):
    raise ValueError("Relayer state volume is not mounted")

secrets = bootstrap["secret_arns"]
modes = "l1-operations,fpc-funding" if release["submission_enabled"] else "l1-operations"
lines = [
    env_line("AWS_REGION", region),
    env_line("OXIDE_BRIDGE_RECEIPT", "/receipts/bridge.json"),
    env_line("OXIDE_CHANNEL_RECEIPT", "/receipts/channel.json"),
    env_line("OXIDE_FLEET_RECEIPT", "/receipts/fleet.json"),
    env_line("READ_L1_RPC_URL", secret(secrets["l1-rpc-url"], region)),
    env_line("AZTEC_NODE_URL", variable(bootstrap["aztec_node_url_parameter"], region)),
    env_line("OXIDE_RELAYER_MODES", modes),
    env_line("DISABLE_EXECUTION", "false" if release["submission_enabled"] else "true"),
    env_line("OXIDE_RELAYER_STATE_PATH", "/data/oxide-relayer-{portal}.sqlite3"),
]
if manifest_url is not None:
    lines.append(env_line("OXIDE_DEPLOYMENT_ENV_MANIFEST_URL", manifest_url))
if release.get("allow_unprofitable", False):
    lines.append(env_line("OXIDE_RELAYER_ALLOW_UNPROFITABLE", "true"))
if release["aztec_api_key_enabled"]:
    lines.append(env_line("AZTEC_NODE_API_KEY", secret(secrets["aztec-node-api-key"], region)))
if release["submission_enabled"]:
    lines.append(env_line("OXIDE_RELAYER_SIGNER", "env"))
    lines.append(env_line("L1_PRIVATE_KEY", secret(secrets["l1-private-key"], region)))

directory = Path("/run/oxide-relayer")
directory.mkdir(mode=0o700, exist_ok=True)
receipt_directory = directory / "receipts"
receipt_directory.mkdir(mode=0o755, exist_ok=True)
for name, body in receipts.items():
    atomic_write(receipt_directory / (name + ".json"), body.decode("utf-8"), 0o644)
atomic_write(directory / "runtime.env", "".join(lines))
atomic_write(directory / "image-uri", release["image_uri"] + "\n")
atomic_write(directory / "portal-address", release["portal_address"].lower() + "\n")
