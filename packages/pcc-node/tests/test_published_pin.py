"""Every pcc-node install line the site serves or the docs print installs one commit, and the
wheel built from that commit holds every file the current source package ships.

The installer's ``PCC_NODE_COMMIT`` is the pin. Each published install line must name it, no
published ``pip install`` may name pcc-node without it, and the wheel built from the pin is
compared with ``packages/pcc-node/pcc_node`` in this checkout. A file the source package has
gained since the pin fails the wheel check until the pin advances past it, or until the file
is listed in ``PENDING_AFTER_PIN`` (for a change that must land before the pin can move).
"""

import ast
import io
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import zipfile

import pytest

try:
    import tomllib
except ImportError:  # Python < 3.11
    tomllib = None


ROOT = Path(__file__).resolve().parents[3]
SUBDIR = "packages/pcc-node"
INSTALL_SH = ROOT / "apps/dashboard/public/install.sh"
PUBLIC = ROOT / "apps/dashboard/public"
PUBLIC_SUFFIXES = (".md", ".txt", ".json", ".sh", ".html")
PUBLISHED_EXTRA = (
    "apps/dashboard/src/pages/LandingPage.tsx",
    "CLAUDE.md",
    "skills/pcc/SKILL.md",
    ".claude/skills/pcc/SKILL.md",
    "docs/AGENT_INTEGRATION.md",
    "docs/EXTENDING_PCC.md",
    "PCC-NETWORK.md",
    "packages/trilobio/README.md",
)
PUBLISHED = sorted(
    {
        path.relative_to(ROOT).as_posix()
        for path in PUBLIC.rglob("*")
        if path.is_file() and path.name.endswith(PUBLIC_SUFFIXES)
    }
    | {path.relative_to(ROOT).as_posix() for path in (ROOT / "starter/runbook").glob("*.md")}
    | set(PUBLISHED_EXTRA)
)
# Each of these prints the pinned install line at least once.
MUST_PIN = (
    "apps/dashboard/public/install.sh",
    "apps/dashboard/public/agent-package.json",
    "apps/dashboard/public/llms.txt",
    "apps/dashboard/public/skills/pcc.md",
    "apps/dashboard/public/whitepaper.md",
    "CLAUDE.md",
    "skills/pcc/SKILL.md",
    ".claude/skills/pcc/SKILL.md",
    "starter/runbook/00-prerequisites.md",
    "docs/AGENT_INTEGRATION.md",
    "docs/EXTENDING_PCC.md",
    "PCC-NETWORK.md",
    "packages/trilobio/README.md",
)
# Files the current source package ships that the pinned wheel may still lack. Starts empty:
# list a path here only while the change that adds it waits for the pin to move.
PENDING_AFTER_PIN = frozenset()

COMMIT_LINE = re.compile(r'^PCC_NODE_COMMIT="([^"\n]*)"$', re.M)
PINNED_SPEC = re.compile(
    r"physical-capability-cloud(?:\.git)?@([^#\s\"'`\\]+)#subdirectory=packages/pcc-node"
)
PIP_INSTALL = re.compile(r"\bpip3?\s+install\b")
# A shell command, code span, tag or JSON-escaped line ends here; a backslash-continued
# shell line does not.
COMMAND_END = re.compile(r"(?<!\\)\n|\\n|&&|[;|`<>]")
PACKAGE_NAME = re.compile(r"(?<![\w/.-])pcc-node(?![\w-])")
EXPECTED_INCLUDE = ["pcc_node", "pcc_node.*"]
SKIPPED_PARTS = ("__pycache__", "build")


def installer_pin(script=INSTALL_SH):
    commits = COMMIT_LINE.findall(script.read_text(encoding="utf-8"))
    assert len(commits) == 1, f"{script} must have exactly one PCC_NODE_COMMIT line: {commits}"
    assert re.fullmatch(r"[0-9a-f]{40}", commits[0]), commits[0]
    return commits[0]


def bare_installs(text, pin):
    """Return each ``pip install`` / ``pip3 install`` that names pcc-node without the pin.

    Every occurrence is judged on its own: a pinned line elsewhere in the text, or earlier on
    the same line, does not excuse it.
    """
    valid = re.compile(
        r"pcc-node(?:\[[^\]\s]*\])? @ git\+https://github\.com/LamaSu/physical-capability-cloud"
        r"(?:\.git)?@" + re.escape(pin) + r"#subdirectory=packages/pcc-node"
    )
    findings = []
    for match in PIP_INSTALL.finditer(text):
        rest = text[match.end():]
        end = COMMAND_END.search(rest)
        arguments = rest[: end.start()] if end else rest
        if PACKAGE_NAME.search(valid.sub("", arguments)):
            line = text.count("\n", 0, match.start()) + 1
            command = " ".join((match.group(0) + arguments).replace("\\\n", " ").split())
            findings.append(f"line {line}: {command}")
    return findings


def test_every_published_install_line_names_the_installer_pin():
    pin = installer_pin()
    missing = [name for name in PUBLISHED_EXTRA + MUST_PIN if not (ROOT / name).is_file()]
    assert not missing, missing
    assert set(MUST_PIN) <= set(PUBLISHED)
    assert "starter/runbook/00-prerequisites.md" in PUBLISHED
    wrong = []
    for name in PUBLISHED:
        names = PINNED_SPEC.findall((ROOT / name).read_text(encoding="utf-8"))
        allowed = {pin, "${PCC_NODE_COMMIT}"} if name.endswith("install.sh") else {pin}
        wrong.extend(f"{name}: {found}" for found in names if found not in allowed)
        if name in MUST_PIN:
            assert names, f"{name} prints no pinned pcc-node install line"
    assert not wrong, f"pinned specs that don't name the installer's pin {pin}: {wrong}"


def test_no_bare_install_line():
    pin = installer_pin()
    findings = []
    for name in PUBLISHED:
        findings.extend(
            f"{name} {finding}"
            for finding in bare_installs((ROOT / name).read_text(encoding="utf-8"), pin)
        )
    assert not findings, (
        "pcc-node installs that don't name the installer's pin "
        f"(install from git+https://github.com/LamaSu/physical-capability-cloud@{pin}"
        f"#subdirectory=packages/pcc-node): {findings}"
    )


def test_bare_install_helper():
    pin = "a" * 40
    pinned = (
        'python3 -m pip install "pcc-node[crypto] @ git+https://github.com/LamaSu/'
        f'physical-capability-cloud@{pin}#subdirectory=packages/pcc-node"'
    )
    assert bare_installs("pip install pcc-node", pin) == ["line 1: pip install pcc-node"]
    assert bare_installs(pinned + "\npip install pcc-node\n", pin) == [
        "line 2: pip install pcc-node"
    ]
    assert len(bare_installs(pinned + " ; pip install pcc-node", pin)) == 1
    assert bare_installs("pip3 install pcc-node[crypto]", pin) == [
        "line 1: pip3 install pcc-node[crypto]"
    ]
    assert bare_installs(pinned, pin) == []
    assert bare_installs(pinned.replace(".git@", "@").replace("cloud@", "cloud.git@"), pin) == []
    assert bare_installs(pinned + " && pcc-node start", pin) == []
    assert len(bare_installs(pinned.replace(pin, "b" * 40), pin)) == 1
    assert bare_installs('pip3 install --user --quiet --upgrade "$SPEC" \\\n  || exit 1', pin) == []
    assert bare_installs("x\npip install --user \\\n  pcc-node\n", pin) == [
        "line 2: pip install --user pcc-node"
    ]


def _git(repo, *args, **kwargs):
    return subprocess.run(
        ["git", "-C", str(repo), *args], capture_output=True, timeout=120, **kwargs
    )


def _ensure_commit(repo, commit):
    if _git(repo, "cat-file", "-e", commit + "^{commit}").returncode == 0:
        return None
    fetched = _git(repo, "fetch", "--depth=1", "origin", commit, text=True)
    if _git(repo, "cat-file", "-e", commit + "^{commit}").returncode == 0:
        return None
    return f"commit {commit} is not in {repo} and fetching it failed: {fetched.stderr.strip()}"


def _read_pyproject(path):
    text = path.read_text(encoding="utf-8")
    if tomllib is not None:
        return tomllib.loads(text)
    # Fallback for single-line values only: enough for the tables read here.
    data, table = {}, {}
    for line in text.splitlines():
        line = line.strip()
        if line.startswith("[") and line.endswith("]"):
            table = data
            for part in line.strip("[]").split("."):
                table = table.setdefault(part.strip(), {})
        elif "=" in line and not line.startswith("#"):
            key, value = line.split("=", 1)
            try:
                table[key.strip().strip('"')] = ast.literal_eval(value.strip())
            except (SyntaxError, ValueError):
                pass
    return data


def _console_script(pyproject):
    return pyproject.get("project", {}).get("scripts", {}).get("pcc-node")


def _include(pyproject):
    find = pyproject.get("tool", {}).get("setuptools", {}).get("packages", {}).get("find", {})
    return find.get("include")


def current_package_files(package_dir):
    root = package_dir / "pcc_node"
    files = set()
    for path in root.rglob("*"):
        parts = path.relative_to(package_dir).parts
        if (
            not path.is_file()
            or any(part in SKIPPED_PARTS or part.endswith(".egg-info") for part in parts)
            or path.name.endswith(".pyc")
        ):
            continue
        files.add("/".join(parts))
    return files


def build_wheel(source, output):
    try:
        import setuptools
    except ImportError:
        local_backend = False
    else:
        local_backend = int(setuptools.__version__.split(".", 1)[0]) >= 68
    command = [sys.executable, "-m", "pip", "wheel", "--no-deps"]
    if local_backend:
        command.extend(["--no-index", "--no-build-isolation"])
    command.extend(["-w", str(output), str(source)])
    output.mkdir(parents=True, exist_ok=True)
    result = subprocess.run(
        command,
        cwd=output,
        env={**os.environ, "PIP_DISABLE_PIP_VERSION_CHECK": "1", "PIP_NO_CACHE_DIR": "1"},
        capture_output=True,
        text=True,
        timeout=300,
    )
    wheels = list(output.glob("*.whl"))
    if result.returncode != 0 or len(wheels) != 1:
        return None, (result.stdout + result.stderr)[-2000:]
    with zipfile.ZipFile(wheels[0]) as wheel:
        return {name for name in wheel.namelist() if not name.endswith("/")}, None


def check_pin(repo, commit, package_dir, pending, workdir, subdir=SUBDIR):
    """Return findings for the pcc-node package at ``commit`` against ``package_dir`` now."""
    problem = _ensure_commit(repo, commit)
    if problem:
        return [problem]
    archive = _git(repo, "archive", "--format=tar", commit, subdir)
    if archive.returncode != 0:
        return [f"{commit} has no {subdir}: {archive.stderr.decode(errors='replace').strip()}"]
    extracted = workdir / "pin"
    with tarfile.open(fileobj=io.BytesIO(archive.stdout)) as tar:
        if hasattr(tarfile, "data_filter"):
            tar.extractall(extracted, filter="data")
        else:
            tar.extractall(extracted)
    source = extracted / subdir

    findings = []
    pinned = _read_pyproject(source / "pyproject.toml")
    if _include(pinned) != EXPECTED_INCLUDE:
        findings.append(
            f"{commit}'s pyproject.toml has no [tool.setuptools.packages.find] include list "
            f"{EXPECTED_INCLUDE} (found {_include(pinned)!r}): advance the pin to a commit "
            "that lists the package explicitly"
        )
    script = _console_script(_read_pyproject(package_dir / "pyproject.toml"))
    if script:
        module = script.split(":", 1)[0].replace(".", "/")
        if not ((source / (module + ".py")).is_file() or (source / module / "__init__.py").is_file()):
            findings.append(
                f"pcc-node's console script {script} needs {module}.py, which {commit} does "
                "not ship: advance the pin"
            )
        if _console_script(pinned) != script:
            findings.append(
                f"{commit} declares the pcc-node console script as {_console_script(pinned)!r}, "
                f"not {script!r}: advance the pin"
            )

    wheel, error = build_wheel(source, workdir / "wheel")
    if wheel is None:
        return findings + [f"building the wheel from {commit} failed:\n{error}"]
    missing = current_package_files(package_dir) - wheel
    for path in sorted(missing - pending):
        findings.append(
            f"{path} is in the current source package but not in the wheel built from "
            f"{commit}: advance the pin to a commit that ships it, or list it in "
            "PENDING_AFTER_PIN"
        )
    for path in sorted(pending - missing):
        findings.append(
            f"{path} is listed in PENDING_AFTER_PIN, but it is no longer missing from the "
            f"wheel built from {commit}: remove it from PENDING_AFTER_PIN"
        )
    return findings


def test_pinned_wheel_holds_every_current_package_file(tmp_path):
    findings = check_pin(ROOT, installer_pin(), ROOT / SUBDIR, PENDING_AFTER_PIN, tmp_path)
    assert not findings, "\n".join(findings)


PYPROJECT = """\
[project]
name = "pcc-node"
version = "0.1.0"
requires-python = ">=3.9"

[project.scripts]
pcc-node = "pcc_node._entry:run"

[build-system]
requires = ["setuptools>=68"]
build-backend = "setuptools.build_meta"

[tool.setuptools]
include-package-data = true

[tool.setuptools.packages.find]
include = ["pcc_node", "pcc_node.*"]

[tool.setuptools.package-data]
pcc_node = ["data/*.json"]
"""
OLD_PYPROJECT = """\
[project]
name = "pcc-node"
version = "0.1.0"
requires-python = ">=3.9"

[project.scripts]
pcc-node = "pcc_node.cli:main"

[build-system]
requires = ["setuptools>=68"]
build-backend = "setuptools.build_meta"
"""


def _write(root, files):
    for name, body in files.items():
        path = root / SUBDIR / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body, encoding="utf-8")


def _commit(repo, message):
    assert _git(repo, "add", "-A").returncode == 0
    result = _git(
        repo,
        "-c", "user.name=pin-test",
        "-c", "user.email=pin-test@example.invalid",
        "-c", "commit.gpgsign=false",
        "commit", "-q", "-m", message,
        text=True,
    )
    assert result.returncode == 0, result.stderr
    return _git(repo, "rev-parse", "HEAD", text=True).stdout.strip()


@pytest.fixture
def repo(tmp_path):
    repo = tmp_path / "repo"
    repo.mkdir()
    result = _git(repo, "init", "-q", text=True)
    assert result.returncode == 0, result.stderr
    return repo


def test_check_pin_flags_new_module_in_existing_package(repo, tmp_path):
    _write(repo, {
        "pyproject.toml": PYPROJECT,
        "pcc_node/__init__.py": "",
        "pcc_node/_entry.py": "def run():\n    pass\n",
        "pcc_node/sub/__init__.py": "",
    })
    commit_a = _commit(repo, "A")
    package = repo / SUBDIR

    _write(repo, {"pcc_node/sub/extra.py": "VALUE = 1\n"})
    findings = check_pin(repo, commit_a, package, frozenset(), tmp_path / "1")
    assert len(findings) == 1, findings
    assert findings[0].startswith("pcc_node/sub/extra.py ")
    assert "advance the pin" in findings[0] and "PENDING_AFTER_PIN" in findings[0]
    assert check_pin(
        repo, commit_a, package, frozenset({"pcc_node/sub/extra.py"}), tmp_path / "2"
    ) == []

    # Package data that is not Python counts too.
    _write(repo, {"pcc_node/data/table.json": "{}\n"})
    findings = check_pin(
        repo, commit_a, package, frozenset({"pcc_node/sub/extra.py"}), tmp_path / "3"
    )
    assert len(findings) == 1, findings
    assert findings[0].startswith("pcc_node/data/table.json ")

    # Once a commit ships both, nothing is missing, and a stale listing fails.
    commit_b = _commit(repo, "B")
    assert check_pin(repo, commit_b, package, frozenset(), tmp_path / "4") == []
    findings = check_pin(
        repo, commit_b, package, frozenset({"pcc_node/sub/extra.py"}), tmp_path / "5"
    )
    assert len(findings) == 1, findings
    assert findings[0].startswith("pcc_node/sub/extra.py is listed in PENDING_AFTER_PIN")
    assert "remove it" in findings[0]


def test_check_pin_flags_older_commit_without_include_list_or_entry_module(repo, tmp_path):
    _write(repo, {
        "pyproject.toml": OLD_PYPROJECT,
        "pcc_node/__init__.py": "",
        "pcc_node/cli.py": "def main():\n    pass\n",
    })
    old = _commit(repo, "old")
    _write(repo, {"pyproject.toml": PYPROJECT, "pcc_node/_entry.py": "def run():\n    pass\n"})
    _commit(repo, "new")

    findings = check_pin(repo, old, repo / SUBDIR, frozenset(), tmp_path / "check")
    text = "\n".join(findings)
    assert "[tool.setuptools.packages.find] include list" in text, text
    assert "needs pcc_node/_entry.py" in text, text
    assert any(finding.startswith("pcc_node/_entry.py ") for finding in findings), text
