"""Offline negative tests for the pinned download step; no Docker daemon required."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parent
DOCKERFILE = ROOT / "orca-server.dockerfile"


class DownloadGuardTest(unittest.TestCase):
    def run_step(self, architecture):
        text = DOCKERFILE.read_text()
        step = text.split("RUN set -eu; \\\n", 1)[1].split("\nFROM scratch", 1)[0]
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            (path / "bin").mkdir()
            curl = path / "bin/curl"
            curl.write_text("#!/bin/sh\nprintf synthetic > \"$OUTPUT_FIXTURE\"\n")
            curl.chmod(0o755)
            tar = path / "bin/tar"
            tar.write_text("#!/bin/sh\ntouch \"$EXTRACTED_MARKER\"\n")
            tar.chmod(0o755)
            step = step.replace("/tmp/orca.tar.gz", str(path / "download"))
            step = step.replace("/out/", str(path / "out") + "/")
            env = dict(os.environ, TARGETARCH=architecture,
                       PATH=str(path / "bin") + os.pathsep + os.environ["PATH"],
                       OUTPUT_FIXTURE=str(path / "download"),
                       EXTRACTED_MARKER=str(path / "extracted"))
            result = subprocess.run(["sh", "-c", "set -eu; " + step], env=env,
                                    capture_output=True, timeout=10)
            return result.returncode, (path / "extracted").exists()

    def test_bad_checksum_never_extracts_for_supported_architectures(self):
        for arch in ("amd64", "arm64"):
            with self.subTest(arch=arch):
                code, extracted = self.run_step(arch)
                self.assertNotEqual(code, 0)
                self.assertFalse(extracted)

    def test_unknown_architecture_never_extracts(self):
        code, extracted = self.run_step("riscv64")
        self.assertNotEqual(code, 0)
        self.assertFalse(extracted)

    def test_fixed_startup_helper_is_packaged_and_shell_valid(self):
        helper = ROOT / "orca-server-start"
        self.assertIn("COPY orca-server-start /src/orca-server-start", DOCKERFILE.read_text())
        self.assertIn("install -m 0755 /src/orca-server-start /out/opt/orca-server/bin/orca-server-start", DOCKERFILE.read_text())
        result = subprocess.run(["sh", "-n", str(helper)], capture_output=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr.decode(errors="replace"))

    def test_recipe_and_mission_keep_distinct_workspace_semantics(self):
        helper = (ROOT / "orca-server-start").read_text()
        self.assertIn("verify_git_root \"$project_root\"", helper)
        self.assertIn("reject_git_context \"$project_root\"", helper)
        self.assertIn("identity)", helper)
        self.assertIn("--recipe-json", helper)
        self.assertIn("--refuse-public --recipe-json", helper)
        self.assertIn(": > \"$output_file\"", helper)


if __name__ == "__main__":
    unittest.main()
