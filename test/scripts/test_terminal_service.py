import contextlib
import io
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from scripts import terminal_service as service


class TerminalServiceTest(unittest.TestCase):
    def test_preview_is_offline_and_rejects_public_ip(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(service, "DATA", Path(tmp) / "data"):
            result = io.StringIO()
            with patch.object(sys, "argv", ["terminal_service.py", "preview"]), contextlib.redirect_stdout(result):
                service.main()
            self.assertIn('"--offline"', result.getvalue())
            self.assertIn("https://127.0.0.1:9443", result.getvalue())
            self.assertFalse(service.DATA.exists())
            with patch.object(sys, "argv", ["terminal_service.py", "preview", "--ip", "203.0.113.4"]):
                with self.assertRaises(SystemExit):
                    service.main()

    @unittest.skipUnless(sys.platform.startswith("linux"), "Linux user service")
    def test_install_reuses_key_and_only_calls_user_manager(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(service, "DATA", Path(tmp) / "data"), \
                patch.object(service, "UNIT", Path(tmp) / "user/endless-terminal.service"):
            real_run = subprocess.run
            calls = []

            def run(cmd, *args, **kwargs):
                if cmd[0] == "systemctl":
                    calls.append(cmd)
                    return subprocess.CompletedProcess(cmd, 0)
                return real_run(cmd, *args, **kwargs)

            with patch.object(subprocess, "run", run), patch.object(subprocess, "call", return_value=0) as control, \
                    patch.object(sys, "argv", ["terminal_service.py", "install", "--monitor", "sample"]):
                with self.assertRaises(SystemExit) as result:
                    service.main()
                self.assertEqual(result.exception.code, 0)
                key = service.DATA / "direct.key"
                before = key.stat()
                with self.assertRaises(SystemExit):
                    service.main()
                self.assertEqual(before.st_ino, key.stat().st_ino)
                self.assertFalse(before.st_mode & 0o077)
                self.assertIn('"--monitor" "sample"', service.UNIT.read_text())
                self.assertTrue(all(cmd[1] == "--user" for cmd in calls))
                control.assert_called_with(["systemctl", "--user", "restart", service.UNIT.name])
