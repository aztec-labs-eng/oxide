import base64
import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

module_spec = importlib.util.spec_from_file_location("desired_host", Path(__file__).with_name("desired_host.py"))
host = importlib.util.module_from_spec(module_spec)
module_spec.loader.exec_module(host)


class HostPostconditions(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        root = Path(self.directory.name)
        self.remap = lambda value: root / str(value).lstrip("/") if str(value).startswith("/etc/") or str(value) in ["/etc/default", "/etc/systemd/system"] else Path(value)
        self.addCleanup(patch.stopall)
        patch.object(host, "Path", side_effect=self.remap).start()
        self.spec = {"service": "oxide-account-service", "image": "image@sha256:abc", "unit": "the reviewed unit"}
        self.env = {"OXIDE_ACCOUNT_PRIVATE_KEY": "secret", "OTHER": "value"}
        for file, value in {"/etc/default/oxide-account-service": "OTHER=value\nOXIDE_ACCOUNT_PRIVATE_KEY=secret\n", "/etc/default/oxide-account-service.run": "IMAGE_URI=image@sha256:abc\nHTTP_PORT=\n", "/etc/systemd/system/oxide-account-service.service": "the reviewed unit"}.items():
            target = self.remap(file)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(value)
        self.container = {"Image": "image-id", "Config": {"Image": self.spec["image"], "Env": ["OTHER=value", "OXIDE_ACCOUNT_PRIVATE_KEY=secret", "PATH=/usr/bin"]}, "State": {"Running": True}}
        self.commands = []
        self.was_enabled = True
        self.was_active = True
        def command(args, **kwargs):
            self.commands.append(args)
            if args[:2] == ["systemctl", "is-enabled"]:
                return subprocess.CompletedProcess(args, 0 if self.was_enabled else 1, "", "")
            if args[:2] == ["systemctl", "is-active"]:
                return subprocess.CompletedProcess(args, 0 if self.was_active else 1, "", "")
            if args[:3] == ["docker", "container", "inspect"]:
                return subprocess.CompletedProcess(args, 0, json.dumps([self.container]), "")
            if args[:3] == ["docker", "image", "inspect"]:
                return subprocess.CompletedProcess(args, 0, json.dumps([{"Id": "image-id", "Config": {"Env": ["PATH=/usr/bin"]}}]), "")
            return subprocess.CompletedProcess(args, 0, "", "")
        patch.object(host.subprocess, "run", side_effect=command).start()

    def test_complete_requires_the_actual_runtime_and_restart_files(self):
        result = host.inspect(self.spec, self.env)
        self.assertTrue(result["complete"])
        self.assertNotIn("secret", json.dumps(result))
        self.remap("/etc/default/oxide-account-service.run").unlink()
        self.assertFalse(host.inspect(self.spec, self.env)["complete"])

    def test_actual_image_and_secret_drift_are_visible(self):
        before = host.inspect(self.spec, self.env)
        self.container["Config"]["Image"] = "old-image"
        changed = host.inspect(self.spec, self.env)
        self.assertFalse(changed["complete"])
        self.assertNotEqual(before["state"], changed["state"])
        self.container["Config"]["Image"] = self.spec["image"]
        self.container["Config"]["Env"][1] = "OXIDE_ACCOUNT_PRIVATE_KEY=other"
        self.assertFalse(host.inspect(self.spec, self.env)["complete"])

    def test_a_container_image_name_does_not_prove_its_content(self):
        self.container["Image"] = "different-image-id"
        self.assertFalse(host.inspect(self.spec, self.env)["complete"])

    def test_rollback_restores_files_modes_and_prior_service_state(self):
        for enabled, active in [(False, False), (True, False), (False, True), (True, True)]:
            with self.subTest(enabled=enabled, active=active):
                self.commands.clear()
                self.was_enabled, self.was_active = enabled, active
                target = self.remap("/etc/default/oxide-account-service")
                target.write_text("original\n")
                target.chmod(0o600)
                payload = {**self.spec, "values": self.env, "secrets": {}, "region": "us-east-1", "stage": "exit 1"}
                def stage(args, **kwargs):
                    if args[0] == "bash":
                        target.write_text("failed replacement\n")
                        target.chmod(0o644)
                        raise subprocess.CalledProcessError(1, "stage")
                    self.commands.append(args)
                with patch.object(host.sys, "argv", ["runner", "apply", base64.b64encode(json.dumps(payload).encode()).decode()]), patch.object(host, "run", side_effect=stage), patch.object(host, "inspect", return_value={"complete": False, "state": None}):
                    with self.assertRaises(ValueError):
                        host.main()
                self.assertEqual(target.read_text(), "original\n")
                self.assertEqual(target.stat().st_mode & 0o777, 0o600)
                self.assertEqual(["systemctl", "enable", self.spec["service"]] in self.commands, enabled)
                self.assertEqual(["systemctl", "restart", self.spec["service"]] in self.commands, active)
                self.assertIn(["systemctl", "disable", self.spec["service"]], self.commands)

    def test_failed_first_install_stops_and_disables_the_failed_service(self):
        self.remap("/etc/systemd/system/oxide-account-service.service").unlink()
        payload = {**self.spec, "values": self.env, "secrets": {}, "region": "us-east-1", "stage": "exit 1"}
        patch.object(host.sys, "argv", ["runner", "apply", base64.b64encode(json.dumps(payload).encode()).decode()]).start()
        patch.object(host, "run", side_effect=subprocess.CalledProcessError(1, "stage")).start()
        patch.object(host, "inspect", return_value={"complete": False, "state": None}).start()
        with self.assertRaises(ValueError):
            host.main()
        self.assertIn(["systemctl", "stop", self.spec["service"]], self.commands)
        self.assertIn(["docker", "rm", "-f", self.spec["service"]], self.commands)
        self.assertIn(["systemctl", "disable", self.spec["service"]], self.commands)


if __name__ == "__main__":
    unittest.main()
