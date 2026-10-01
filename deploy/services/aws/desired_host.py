import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import urllib.request


def run(args, **kwargs):
    return subprocess.run(args, check=True, capture_output=True, text=True, **kwargs).stdout


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def secret(ref):
    if ref["service"] == "ssm":
        response = json.loads(run(["aws", "ssm", "get-parameter", "--name", ref["name"] + ":" + ref["version"], "--with-decryption", "--output", "json"]))["Parameter"]
        value, version = response.get("Value"), str(response.get("Version"))
    else:
        response = json.loads(run(["aws", "secretsmanager", "get-secret-value", "--secret-id", ref["name"], "--version-id", ref["version"], "--output", "json"]))
        value, version = response.get("SecretString"), response.get("VersionId")
    if version != ref["version"]:
        raise ValueError("Secret version mismatch")
    if ref.get("jsonField"):
        value = json.loads(value)[ref["jsonField"]]
    if not isinstance(value, str) or not value or "\n" in value or "\r" in value or "\x00" in value:
        raise ValueError("Invalid runtime secret")
    return value


def inspect(spec, environment):
    name = spec["service"]
    response = subprocess.run(["docker", "container", "inspect", name], capture_output=True, text=True)
    if response.returncode:
        if "No such container" not in response.stderr and "No such object" not in response.stderr:
            raise ValueError("Container inspection failed")
        return {"state": None, "complete": False}
    container = json.loads(response.stdout)[0]
    actual = dict(item.split("=", 1) for item in container["Config"]["Env"])
    target_response = subprocess.run(["docker", "image", "inspect", spec["image"]], capture_output=True, text=True)
    target = json.loads(target_response.stdout)[0] if target_response.returncode == 0 else None
    defaults = (target or {}).get("Config", {}).get("Env") or []
    expected = {**dict(item.split("=", 1) for item in defaults), **environment}
    relevant = actual
    unit_path = Path("/etc/systemd/system") / (name + ".service")
    unit = unit_path.read_text() if unit_path.exists() else ""
    image = container["Config"]["Image"]
    running = container["State"]["Running"]
    enabled = subprocess.run(["systemctl", "is-enabled", "--quiet", name]).returncode == 0
    active = subprocess.run(["systemctl", "is-active", "--quiet", name]).returncode == 0
    healthy = running
    if healthy and spec.get("port"):
        try:
            with urllib.request.urlopen("http://127.0.0.1:" + str(spec["port"]) + "/health", timeout=5) as response:
                healthy = response.status == 200 and b"ok" in response.read()
        except Exception:
            healthy = False
    persistent = Path("/etc/default") / name
    disk = persistent.read_text() if persistent.exists() else ""
    expected_disk = "".join(key + "=" + value + "\n" for key, value in sorted(environment.items()))
    run_path = Path("/etc/default") / (name + ".run")
    run_config = run_path.read_text() if run_path.exists() else ""
    run_values = dict(line.split("=", 1) for line in run_config.splitlines() if "=" in line)
    expected_run = {"IMAGE_URI": spec["image"], "HTTP_PORT": str(spec.get("port") or "")}
    if name == "oxide-resolver-watcher":
        expected_run["DATA_DIR"] = environment["OXIDE_RESOLVER_DATA_DIR"]
    if name == "oxide-relayer":
        expected_run["DATA_DIR"] = str(Path(environment["OXIDE_RELAYER_STATE_PATH"]).parent)
    config = {"image": image, "imageId": container["Image"], "environment": relevant, "unit": unit, "disk": disk, "run": run_config}
    return {"state": fingerprint(config), "complete": bool(target) and container["Image"] == target["Id"] and image == spec["image"] and relevant == expected and unit == spec["unit"] and disk == expected_disk and all(run_values.get(key) == value for key, value in expected_run.items()) and healthy and enabled and active}


def main():
    os.umask(0o077)
    spec = json.loads(base64.b64decode(sys.argv[2]))
    name = spec["service"]
    if name not in ["oxide-account-service", "oxide-resolver-watcher", "oxide-relayer", "oxide-resolver-gateway"]:
        raise ValueError("Unsupported service")
    os.environ["AWS_DEFAULT_REGION"] = spec["region"]
    os.environ["AWS_REGION"] = spec["region"]
    os.environ["AWS_PAGER"] = ""
    environment = dict(spec["values"])
    for key, ref in spec["secrets"].items():
        environment[key] = secret(ref)
    if any("\n" in v or "\r" in v or "\x00" in v for v in environment.values()):
        raise ValueError("Invalid environment value")
    before = inspect(spec, environment)
    if sys.argv[1] == "observe" or before["complete"]:
        print(json.dumps(before))
        return
    if sys.argv[1] != "apply":
        raise ValueError("Unsupported operation")
    with tempfile.TemporaryDirectory(prefix="oxide-desired-") as directory:
        root = Path(directory)
        (root / (name + ".service")).write_text(spec["unit"])
        stage = root / "stage.sh"
        stage.write_text(spec["stage"])
        files = [Path("/etc/default") / name, Path("/etc/default") / (name + ".run"), Path("/etc/systemd/system") / (name + ".service")]
        backups = [(file, file.read_bytes() if file.exists() else None, file.stat().st_mode & 0o777 if file.exists() else None) for file in files]
        had_unit = backups[-1][1] is not None
        was_enabled = had_unit and subprocess.run(["systemctl", "is-enabled", "--quiet", name], capture_output=True).returncode == 0
        was_active = had_unit and subprocess.run(["systemctl", "is-active", "--quiet", name], capture_output=True).returncode == 0
        env_body = "".join(key + "=" + value + "\n" for key, value in sorted(environment.items()))
        try:
            run(["bash", str(stage)], env={**os.environ, "SVC": name, "IMAGE_URI": spec["image"], "UNIT_DIR": directory, "ENV_B64": base64.b64encode(env_body.encode()).decode(), "START": "true", "HEALTH_PORT": str(spec.get("port") or "")})
            for _ in range(60):
                after = inspect(spec, environment)
                if after["complete"]:
                    print(json.dumps(after))
                    return
                time.sleep(5)
            raise ValueError("Service did not satisfy its postconditions")
        except Exception:
            subprocess.run(["systemctl", "stop", name], capture_output=True)
            subprocess.run(["docker", "rm", "-f", name], capture_output=True)
            subprocess.run(["systemctl", "disable", name], capture_output=True)
            for file, content, mode in backups:
                if content is not None:
                    file.write_bytes(content)
                    file.chmod(mode)
                elif file.exists():
                    file.unlink()
            subprocess.run(["systemctl", "daemon-reload"], capture_output=True)
            if was_enabled:
                run(["systemctl", "enable", name])
            if was_active:
                run(["systemctl", "restart", name])
            raise ValueError("Service deployment failed; previous files were restored. Inspect the host before retrying.") from None


if __name__ == "__main__":
    try:
        main()
    except Exception:
        print("Desired service operation failed. No secret values are included in this result.", file=sys.stderr)
        sys.exit(1)
