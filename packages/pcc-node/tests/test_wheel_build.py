"""Build a clean source copy and exercise the wheel without the checkout on sys.path."""

import ast
import configparser
import os
from pathlib import Path
import shutil
import subprocess
import sys
import zipfile

import pytest


PKG = Path(__file__).resolve().parents[1]
REPOSITORY = PKG.parents[1]
DIST_INFO = "pcc_node-0.1.0.dist-info/"
TEMPLATES = {
    "pcc_node/ui_templates/camera-viewer.html",
    "pcc_node/ui_templates/device-config.html",
    "pcc_node/ui_templates/job-status.html",
    "pcc_node/ui_templates/plate-layout.html",
    "pcc_node/ui_templates/protocol-builder.html",
}


def test_pyproject_lists_only_the_pcc_node_package():
    entries = {}
    found_section = False
    in_packages = False
    for line in (PKG / "pyproject.toml").read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line.startswith("["):
            in_packages = line == "[tool.setuptools.packages.find]"
            found_section = found_section or in_packages
        elif in_packages and "=" in line:
            key, value = line.split("=", 1)
            entries[key.strip()] = ast.literal_eval(value.strip())
    assert found_section, "Missing [tool.setuptools.packages.find]"
    assert entries["include"] == ["pcc_node", "pcc_node.*"]


def _checkout_build_artifacts():
    artifacts = set(PKG.rglob("*.egg-info"))
    if (PKG / "build").exists():
        artifacts.add(PKG / "build")
    return artifacts


@pytest.fixture(scope="module")
def built_wheel(tmp_path_factory):
    artifacts_before = _checkout_build_artifacts()
    temporary = tmp_path_factory.mktemp("pcc-node-wheel")
    source = temporary / "source"
    source.mkdir()
    for filename in ("pyproject.toml", "MANIFEST.in"):
        shutil.copy2(PKG / filename, source / filename)
    for directory in ("deploy", "pcc_node"):
        shutil.copytree(
            PKG / directory,
            source / directory,
            ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "build", "*.egg-info"),
        )

    # Python 3.12 environments may omit setuptools; let pip fetch it in isolation then.
    try:
        import setuptools
    except ImportError:
        local_backend = False
    else:
        local_backend = int(setuptools.__version__.split(".", 1)[0]) >= 68

    output = temporary / "wheels"
    output.mkdir()
    command = [sys.executable, "-m", "pip", "wheel", "--no-deps"]
    if local_backend:
        command.extend(["--no-index", "--no-build-isolation"])
    command.extend(["-w", str(output), str(source)])
    result = subprocess.run(
        command,
        cwd=temporary,
        env={**os.environ, "PIP_DISABLE_PIP_VERSION_CHECK": "1", "PIP_NO_CACHE_DIR": "1"},
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    wheels = list(output.glob("*.whl"))
    assert len(wheels) == 1, wheels
    assert wheels[0].match("pcc_node-0.1.0-*.whl"), wheels
    return {"wheel": wheels[0], "source": source, "artifacts_before": artifacts_before}


def test_wheel_holds_only_the_package(built_wheel):
    source = built_wheel["source"]
    expected_package = {
        path.relative_to(source).as_posix()
        for path in (source / "pcc_node").rglob("*")
        if path.is_file() and "__pycache__" not in path.parts
    }
    with zipfile.ZipFile(built_wheel["wheel"]) as wheel:
        names = wheel.namelist()
    files = set(names)
    assert len(names) == len(files), "Duplicate wheel entries"
    metadata = {name for name in files if name.startswith(DIST_INFO)}
    assert {
        DIST_INFO + filename
        for filename in ("METADATA", "WHEEL", "RECORD", "entry_points.txt", "top_level.txt")
    } <= metadata
    expected = expected_package | metadata
    assert files == expected, {
        "missing": sorted(expected - files),
        "extra": sorted(files - expected),
    }
    assert TEMPLATES <= files, sorted(TEMPLATES - files)
    assert all("__pycache__" not in Path(name).parts and not name.endswith(".pyc") for name in files)


def test_wheel_declares_the_console_script(built_wheel):
    with zipfile.ZipFile(built_wheel["wheel"]) as wheel:
        entry_points = wheel.read(DIST_INFO + "entry_points.txt").decode("utf-8")
    config = configparser.ConfigParser()
    config.read_string(entry_points)
    assert dict(config["console_scripts"]) == {"pcc-node": "pcc_node._entry:run"}


def test_wheel_imports_in_a_clean_venv_outside_the_tree(built_wheel, tmp_path):
    venv = tmp_path / "venv"
    result = subprocess.run(
        [sys.executable, "-m", "venv", "--without-pip", str(venv)],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    python = venv / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    env = dict(os.environ)
    env.pop("PYTHONPATH", None)
    result = subprocess.run(
        [str(python), "-I", "-c", 'import sysconfig; print(sysconfig.get_paths()["purelib"])'],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    purelib = Path(result.stdout.strip())
    assert purelib.resolve().is_relative_to(venv.resolve()), purelib
    with zipfile.ZipFile(built_wheel["wheel"]) as wheel:
        wheel.extractall(purelib)

    code = (
        "import importlib.resources\n"
        "import pcc_node, pcc_node.spawn_guard, pcc_node._landlock\n"
        "print(pcc_node.__version__, pcc_node.__file__)\n"
        "template = importlib.resources.files('pcc_node.ui_templates').joinpath('job-status.html').read_bytes()\n"
        "print(len(template))\n"
    )
    result = subprocess.run(
        [str(python), "-I", "-c", code],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    lines = result.stdout.splitlines()
    version, filename = lines[0].split(" ", 1)
    assert version == "0.1.0", result.stdout
    imported = Path(filename).resolve()
    assert imported.is_relative_to(purelib.resolve()), result.stdout
    assert not imported.is_relative_to(REPOSITORY), result.stdout
    assert int(lines[1]) > 0, result.stdout


def test_build_leaves_the_checkout_clean(built_wheel):
    new_artifacts = _checkout_build_artifacts() - built_wheel["artifacts_before"]
    assert not new_artifacts, sorted(str(path) for path in new_artifacts)
