#!/usr/bin/env python3
"""Build a clean pcc-node wheel and check its complete file inventory."""

import argparse
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import zipfile


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--no-build-isolation", action="store_true")
    parser.add_argument("package_dir", type=Path)
    args = parser.parse_args()
    package_dir = args.package_dir.resolve()
    if not (package_dir / "pyproject.toml").is_file() or not (
        package_dir / "pcc_node"
    ).is_dir():
        parser.error("package-dir must contain pyproject.toml and pcc_node/")

    expected = {
        path.relative_to(package_dir).as_posix()
        for path in (package_dir / "pcc_node").rglob("*")
        if path.is_file()
        and "__pycache__" not in path.relative_to(package_dir).parts
    }

    try:
        with tempfile.TemporaryDirectory(prefix="pcc-node-wheel-") as scratch:
            scratch_dir = Path(scratch)
            source = scratch_dir / "source"
            output = scratch_dir / "wheels"
            shutil.copytree(package_dir, source)
            command = [sys.executable, "-m", "pip", "wheel", "--no-deps"]
            if args.no_build_isolation:
                command.append("--no-build-isolation")
            command.extend(["-w", str(output), str(source)])
            result = subprocess.run(
                command,
                cwd=scratch_dir,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                errors="replace",
            )
            if result.returncode:
                print("Wheel build failed:", file=sys.stderr)
                # Keep setuptools' diagnosis even when pip adds a long epilogue.
                print("\n".join(result.stdout.splitlines()[-200:]), file=sys.stderr)
                return 1

            wheels = sorted(output.glob("*.whl"))
            if len(wheels) != 1:
                print(f"Expected exactly one wheel, found {len(wheels)}", file=sys.stderr)
                return 1
            wheel = wheels[0]
            metadata_prefix = f"pcc_node-{wheel.name.split('-')[1]}.dist-info/"
            with zipfile.ZipFile(wheel) as archive:
                entries = set(archive.namelist())

            missing = expected - entries
            extra = {
                name
                for name in entries
                if (name not in expected and not name.startswith(metadata_prefix))
                or "__pycache__" in Path(name).parts
                or name.endswith(".pyc")
            }
            for name in sorted(missing):
                print(f"missing: {name}", file=sys.stderr)
            for name in sorted(extra):
                print(f"extra: {name}", file=sys.stderr)
            if missing or extra:
                return 1

            print(
                f"Wheel OK: {len(expected)} package files, "
                f"{len(entries) - len(expected)} dist-info entries"
            )
            return 0
    except (OSError, zipfile.BadZipFile) as error:
        print(f"Wheel check failed: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
