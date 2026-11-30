#!/usr/bin/env python3
"""Replace this process with the fixed Node adapter; timeout owns the same PID."""
import argparse
import os
from pathlib import Path
import shutil
import sys

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--implementation-root", required=True)
args = parser.parse_args()
node = shutil.which("node")
if node is None:
    raise SystemExit(2)
# The shared runner has already removed caller secrets and loader overrides.
os.execve(node, [node, "--no-warnings", "--experimental-vm-modules",
                  str(Path(__file__).with_name("adapter.mjs")),
                  "--implementation-root", args.implementation_root], dict(os.environ))
