#!/usr/bin/env python3
"""Install or check the pinned factory review hooks for this checkout.

The factory lives in its own checkout: set FACTORY_HOME to it. The pinned commit in
.factory/review-revision is copied into the Git common directory, so every worktree
uses the same hooks and review budget. Noam's own guard hooks (gitleaks and the push
checks) keep running: the factory hooks call them first.

    FACTORY_HOME=<skills checkout> python3 scripts/factory-review.py
    python3 scripts/factory-review.py --check
"""
import argparse
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[1]


def git(where, *args, optional=False):
    result = subprocess.run(["git", "-C", str(where), *args], capture_output=True, text=True)
    if not optional or result.returncode != 1:
        result.check_returncode()
    return result.stdout.strip()


def install_source(source, revision, cache):
    if cache.is_dir():
        return
    if not source or not source.is_dir():
        raise ValueError("Factory checkout not found; set FACTORY_HOME to it.")
    if git(source, "cat-file", "-t", revision) != "commit":
        raise ValueError("Pinned factory revision is not a commit in FACTORY_HOME; fetch it first.")
    with tempfile.TemporaryDirectory(dir=cache.parent) as directory:
        temp = Path(directory)
        archive = temp / "source.tar"
        subprocess.run(["git", "-C", str(source), "archive", "-o", str(archive), revision, "factory"],
                       check=True)
        staged = temp / "staged"
        staged.mkdir()
        with tarfile.open(archive) as stream:
            if any(not (item.isfile() or item.isdir()) for item in stream.getmembers()):
                raise ValueError("Unexpected entry in factory archive.")
            stream.extractall(staged, filter="data")
        staged.rename(cache)


def run(check_only):
    home = os.environ.get("FACTORY_HOME")
    source = Path(home).expanduser().resolve() if home else None
    revision = (ROOT / ".factory/review-revision").read_text().strip()
    if not re.fullmatch("[0-9a-f]{40}", revision):
        raise ValueError("Invalid factory revision pin.")
    common = Path(git(ROOT, "rev-parse", "--path-format=absolute", "--git-common-dir"))
    managed = common / "factory-review-hooks"
    guards = str(common / "noam-guard-hooks")
    parent = common / "noam-factory"
    parent.mkdir(exist_ok=True)
    cache = parent / revision
    with (parent / "setup.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        current = git(ROOT, "config", "--path", "--get", "core.hooksPath", optional=True)
        if not check_only:
            install_source(source, revision, cache)
        if not cache.is_dir():
            raise ValueError("Pinned factory is not installed. Run python3 scripts/factory-review.py.")
        if current == str(managed):
            previous = json.loads((managed / "settings.json").read_text())["previous"]
            if previous != guards:
                raise ValueError(f"Factory hooks do not chain Noam's guards (previous path: {previous!r}).")
        elif not check_only and current != guards:
            raise ValueError("Install Noam's guard hooks first (node scripts/install-git-guards.mjs); "
                             f"core.hooksPath is {current or 'unset'!r}.")
        spec = importlib.util.spec_from_file_location("noam_review_hooks",
                                                      cache / "factory/install/review_hooks.py")
        hooks = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(hooks)
        if not check_only:
            hooks.install(ROOT)
        if error := hooks.drift(ROOT):
            raise ValueError(error)
    print(f"Factory review hooks verified at {revision}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--check", action="store_true", help="verify the installed hooks and instructions")
    try:
        run(parser.parse_args().check)
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        parser.exit(1, f"Factory review setup refused: {error}\n")
