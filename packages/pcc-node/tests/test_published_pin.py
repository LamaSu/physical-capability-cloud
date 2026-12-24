"""Every published pcc-node install line pins one commit, and that commit packages every module."""

import ast
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile
import zipfile


PKG = Path(__file__).resolve().parents[1]
REPOSITORY = PKG.parents[1]
PKG_PATH = "packages/pcc-node"
INSTALL_SH = "apps/dashboard/public/install.sh"
PUBLISHED = (
    INSTALL_SH,
    "CLAUDE.md",
    "apps/dashboard/public/agent-package.json",
    "apps/dashboard/public/llms.txt",
    "apps/dashboard/public/skills/pcc.md",
    "skills/pcc/SKILL.md",
    ".claude/skills/pcc/SKILL.md",
    "starter/runbook/00-prerequisites.md",
)
PIN_LINE = re.compile(r'^PCC_NODE_COMMIT="([0-9a-f]{40})"$', re.MULTILINE)
INSTALL_PIN = re.compile(
    r"physical-capability-cloud(?:\.git)?@([0-9a-f]{40})#subdirectory=packages/pcc-node"
)
SKIPPED_PARTS = {"__pycache__", "build"}


def _printed_pin():
    text = (REPOSITORY / INSTALL_SH).read_text(encoding="utf-8")
    pins = PIN_LINE.findall(text)
    assert len(pins) == 1, "{}: expected one PCC_NODE_COMMIT line, found {}".format(INSTALL_SH, pins)
    return pins[0]


def _git(repo, *args, check=True):
    result = subprocess.run(
        ["git", "-C", str(repo)] + list(args),
        capture_output=True,
        timeout=180,
    )
    if check and result.returncode != 0:
        raise AssertionError(
            "git {} failed: {}".format(" ".join(args), result.stderr.decode("utf-8", "replace"))
        )
    return result


def _has_commit(repo, sha):
    return _git(repo, "cat-file", "-e", sha + "^{commit}", check=False).returncode == 0


def _has_path(repo, sha, path):
    return _git(repo, "cat-file", "-e", "{}:{}".format(sha, path), check=False).returncode == 0


def _toml_tables(text):
    """Read the plain `key = value` lines of each TOML table; enough for pyproject.toml."""
    tables = {}
    current = tables.setdefault("", {})
    pending = None
    for raw in text.splitlines():
        line = raw.strip()
        if pending is not None:
            key, value = pending
            value += " " + line
            if value.count("[") > value.count("]"):
                pending = (key, value)
                continue
            pending = None
        elif not line or line.startswith("#"):
            continue
        elif line.startswith("[") and line.endswith("]"):
            current = tables.setdefault(line.strip("[]").strip(), {})
            continue
        elif "=" in line:
            key, value = line.split("=", 1)
            key, value = key.strip().strip("\"'"), value.strip()
            if value.count("[") > value.count("]"):
                pending = (key, value)
                continue
        else:
            continue
        try:
            current[key] = ast.literal_eval(value)
        except (ValueError, SyntaxError):
            current[key] = None
    return tables


def _build_wheel(source, temporary):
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
        cwd=str(temporary),
        env=dict(os.environ, PIP_DISABLE_PIP_VERSION_CHECK="1", PIP_NO_CACHE_DIR="1"),
        capture_output=True,
        text=True,
        timeout=300,
    )
    if result.returncode != 0:
        return None, "pip wheel failed: " + (result.stdout + result.stderr)[-2000:]
    wheels = sorted(output.glob("*.whl"))
    if len(wheels) != 1:
        return None, "pip wheel built {} wheels, expected one".format(len(wheels))
    return wheels[0], None


def _wheel_problems(repo, sha):
    committed = {
        name[len(PKG_PATH) + 1:]
        for name in _git(repo, "ls-tree", "-r", "--name-only", sha, "--", PKG_PATH + "/pcc_node")
        .stdout.decode("utf-8")
        .splitlines()
    }
    with tempfile.TemporaryDirectory(prefix="pcc-node-pin-") as name:
        temporary = Path(name)
        archive = temporary / "source.tar"
        _git(repo, "archive", "--format=tar", "-o", str(archive), sha, PKG_PATH)
        extracted = temporary / "source"
        extracted.mkdir()
        with tarfile.open(str(archive)) as tar:
            if hasattr(tarfile, "data_filter"):
                tar.extractall(str(extracted), filter="data")
            else:
                tar.extractall(str(extracted))
        wheel, error = _build_wheel(extracted / PKG_PATH, temporary)
        if error:
            return ["{}: {}".format(sha, error)]
        with zipfile.ZipFile(str(wheel)) as archive_file:
            packaged = set(archive_file.namelist())
    return [
        "{}: the wheel built from this commit lacks {}".format(sha, path)
        for path in sorted(committed - packaged)
    ]


def check_pin(repo, sha, head_pkg_dir):
    """List what the commit `sha` in `repo` fails to package, measured against `head_pkg_dir`."""
    repo, head_pkg_dir = Path(repo), Path(head_pkg_dir)
    if not _has_commit(repo, sha):
        fetch = _git(repo, "fetch", "--quiet", "--no-tags", "--depth=1", "origin", sha, check=False)
        if not _has_commit(repo, sha):
            return [
                "commit {} is not in {} and `git fetch --depth=1 origin {}` did not bring it: {}".format(
                    sha, repo, sha, fetch.stderr.decode("utf-8", "replace").strip() or "no error output"
                )
            ]

    problems = []
    pinned = _git(repo, "show", "{}:{}/pyproject.toml".format(sha, PKG_PATH), check=False)
    if pinned.returncode != 0:
        return ["{}: has no {}/pyproject.toml".format(sha, PKG_PATH)]
    find = _toml_tables(pinned.stdout.decode("utf-8")).get("tool.setuptools.packages.find")
    if find is None:
        problems.append("{}: pyproject.toml has no [tool.setuptools.packages.find]".format(sha))
    elif find.get("include") != ["pcc_node", "pcc_node.*"]:
        problems.append(
            "{}: [tool.setuptools.packages.find] include is {!r}, not ['pcc_node', 'pcc_node.*']".format(
                sha, find.get("include")
            )
        )

    head = _toml_tables((head_pkg_dir / "pyproject.toml").read_text(encoding="utf-8"))
    for script, target in sorted(head.get("project.scripts", {}).items()):
        module = str(target).split(":", 1)[0].strip()
        path = module.replace(".", "/")
        if not (
            _has_path(repo, sha, "{}/{}.py".format(PKG_PATH, path))
            or _has_path(repo, sha, "{}/{}/__init__.py".format(PKG_PATH, path))
        ):
            problems.append(
                "{}: lacks {}.py, the module of console script {} = {}".format(sha, path, script, target)
            )

    for init in sorted((head_pkg_dir / "pcc_node").rglob("__init__.py")):
        package = init.parent.relative_to(head_pkg_dir)
        if SKIPPED_PARTS.intersection(package.parts) or any(
            part.endswith(".egg-info") for part in package.parts
        ):
            continue
        if not _has_path(repo, sha, "{}/{}/__init__.py".format(PKG_PATH, package.as_posix())):
            problems.append("{}: lacks package {} (no __init__.py)".format(sha, package.as_posix()))

    return problems + _wheel_problems(repo, sha)


def test_every_published_install_line_names_the_installer_pin():
    pin = _printed_pin()
    install = (REPOSITORY / INSTALL_SH).read_text(encoding="utf-8")
    assert install.count(pin) == 1, "{} names the pin {} times".format(INSTALL_SH, install.count(pin))
    for relative in PUBLISHED:
        text = (REPOSITORY / relative).read_text(encoding="utf-8")
        pins = INSTALL_PIN.findall(text)
        if relative != INSTALL_SH:
            assert pins, "{} prints no pinned pcc-node install line".format(relative)
        assert set(pins) <= {pin}, "{} pins {}, install.sh pins {}".format(relative, sorted(set(pins)), pin)


def test_printed_pin_packages_every_declared_module():
    problems = check_pin(REPOSITORY, _printed_pin(), PKG)
    assert problems == [], "\n".join(problems)


def _commit(repo, message):
    _git(repo, "add", "-A")
    _git(
        repo,
        "-c", "user.name=pcc-test",
        "-c", "user.email=pcc-test@example.invalid",
        "-c", "commit.gpgsign=false",
        "-c", "core.hooksPath=" + os.devnull,
        "commit", "--quiet", "--no-verify", "-m", message,
    )
    return _git(repo, "rev-parse", "HEAD").stdout.decode("ascii").strip()


def test_check_pin_names_what_an_older_commit_lacks(tmp_path):
    repo = tmp_path / "repo"
    pkg = repo / PKG_PATH
    (pkg / "pcc_node").mkdir(parents=True)
    _git(tmp_path, "init", "--quiet", str(repo))
    base = (
        "[project]\n"
        'name = "pcc-node"\n'
        'version = "0.1.0"\n'
        'requires-python = ">=3.9"\n'
        "\n"
        "[project.scripts]\n"
        'pcc-node = "pcc_node._entry:run"\n'
        "\n"
        "[build-system]\n"
        'requires = ["setuptools>=68"]\n'
        'build-backend = "setuptools.build_meta"\n'
    )
    (pkg / "pyproject.toml").write_text(base, encoding="utf-8")
    (pkg / "pcc_node" / "__init__.py").write_text('__version__ = "0.1.0"\n', encoding="utf-8")
    (pkg / "pcc_node" / "cli.py").write_text("def main():\n    return 0\n", encoding="utf-8")
    older = _commit(repo, "A: no package list, no entry module")

    (pkg / "pyproject.toml").write_text(
        base + '\n[tool.setuptools.packages.find]\ninclude = ["pcc_node", "pcc_node.*"]\n',
        encoding="utf-8",
    )
    (pkg / "pcc_node" / "_entry.py").write_text("def run():\n    return 0\n", encoding="utf-8")
    (pkg / "pcc_node" / "sub").mkdir()
    (pkg / "pcc_node" / "sub" / "__init__.py").write_text("", encoding="utf-8")
    newer = _commit(repo, "B: package list, entry module, subpackage")

    problems = check_pin(repo, older, pkg)
    report = "\n".join(problems)
    assert any("[tool.setuptools.packages.find]" in problem for problem in problems), report
    assert any("pcc_node/_entry.py" in problem for problem in problems), report
    assert any("pcc_node/sub" in problem for problem in problems), report

    assert check_pin(repo, newer, pkg) == []
