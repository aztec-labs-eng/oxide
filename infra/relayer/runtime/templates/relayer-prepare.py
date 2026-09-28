#!/usr/bin/env python3
"""Load current release settings and secret values immediately before startup."""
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


def env_line(name, value):
    if not value or any(char in value for char in "\r\n\x00"):
        raise ValueError("An invalid value was supplied for " + name)
    return name + "=" + value + "\n"


def atomic_write(path, value):
    temporary = path.with_suffix(".tmp")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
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
manifest_url = urlsplit(release["deployment_env_manifest_url"])
if manifest_url.scheme != "https" or not manifest_url.hostname or manifest_url.username or manifest_url.password:
    raise ValueError("Deployment manifest must use credential-free HTTPS")
if not os.path.ismount("/var/lib/oxide-relayer"):
    raise ValueError("Relayer state volume is not mounted")

secrets = bootstrap["secret_arns"]
lines = [
    env_line("AWS_REGION", region),
    env_line("OXIDE_DEPLOYMENT_ENV_MANIFEST_URL", release["deployment_env_manifest_url"]),
    env_line("OXIDE_PORTAL", release["portal_address"]),
    env_line("READ_L1_RPC_URL", secret(secrets["l1-rpc-url"], region)),
    env_line("AZTEC_NODE_URL", secret(secrets["aztec-node-url"], region)),
    env_line("OXIDE_RELAYER_MODES", "l1-operations"),
    env_line("DISABLE_SUBMISSION", "false" if release["submission_enabled"] else "true"),
    env_line("OXIDE_RELAYER_STATE_PATH", "/data/oxide-relayer-{portal}.sqlite3"),
]
if release["aztec_api_key_enabled"]:
    lines.append(env_line("AZTEC_NODE_API_KEY", secret(secrets["aztec-node-api-key"], region)))
if release["submission_enabled"]:
    lines.append(env_line("OXIDE_RELAYER_SIGNER", "env"))
    lines.append(env_line("L1_PRIVATE_KEY", secret(secrets["l1-private-key"], region)))

directory = Path("/run/oxide-relayer")
directory.mkdir(mode=0o700, exist_ok=True)
atomic_write(directory / "runtime.env", "".join(lines))
atomic_write(directory / "image-uri", release["image_uri"] + "\n")
atomic_write(directory / "portal-address", release["portal_address"].lower() + "\n")
