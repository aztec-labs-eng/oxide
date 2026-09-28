#!/usr/bin/env python3
"""Emit process, L1 cursor, and state volume health without reading secrets."""
import json
import sqlite3
import subprocess
import urllib.request
from datetime import datetime, timezone
from pathlib import Path


bootstrap = json.loads(Path("/etc/oxide/relayer-bootstrap.json").read_text())
root = Path("/var/lib/oxide-relayer")
active = subprocess.run(["systemctl", "is-active", "--quiet", "oxide-relayer.service"], check=False).returncode == 0
mounted = subprocess.run(["mountpoint", "-q", str(root)], check=False).returncode == 0
now = datetime.now(timezone.utc)
ages = []
try:
    portal = Path("/run/oxide-relayer/portal-address").read_text().strip().lower()
    path = root / f"oxide-relayer-{portal}.sqlite3"
    if mounted:
        with sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=2) as db:
            rows = db.execute(
                "SELECT last_polled_at FROM log_cursors WHERE source = 'l1OperationBroadcaster'"
            ).fetchall()
        for (timestamp,) in rows:
            polled = datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
            ages.append(max(0.0, (now - polled).total_seconds()))
except (OSError, sqlite3.Error, ValueError, TypeError):
    pass

disk_free = 0
if mounted:
    import shutil

    disk_free = shutil.disk_usage(root).free

metadata_url = "http://169.254.169.254/latest"
token_request = urllib.request.Request(
    metadata_url + "/api/token", method="PUT", headers={"X-aws-ec2-metadata-token-ttl-seconds": "60"}
)
with urllib.request.urlopen(token_request, timeout=2) as response:
    token = response.read().decode()
instance_request = urllib.request.Request(
    metadata_url + "/meta-data/instance-id", headers={"X-aws-ec2-metadata-token": token}
)
with urllib.request.urlopen(instance_request, timeout=2) as response:
    instance_id = response.read().decode()
dimensions = [{"Name": "Environment", "Value": bootstrap["environment"]}, {"Name": "InstanceId", "Value": instance_id}]
metrics = [
    {"MetricName": "RelayerHealthy", "Dimensions": dimensions, "Value": int(active and mounted), "Unit": "Count"},
    {"MetricName": "CursorAgeSeconds", "Dimensions": dimensions, "Value": max(ages) if ages else 86400.0, "Unit": "Seconds"},
    {"MetricName": "DiskFreeBytes", "Dimensions": dimensions, "Value": disk_free, "Unit": "Bytes"},
]
subprocess.run(
    [
        "aws", "cloudwatch", "put-metric-data", "--region", bootstrap["region"], "--namespace", "Oxide/Relayer",
        "--metric-data", json.dumps(metrics),
    ],
    check=True,
)
