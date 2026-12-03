import os
import shutil
import subprocess
from pathlib import Path

def run(command):
    command = list(command)

    if os.name == "nt" and command[0] == "npm":
        npm = shutil.which("npm.cmd")
        if not npm:
            raise RuntimeError("npm.cmd not found. Reinstall or repair Node.js.")
        command[0] = npm

    if os.name == "nt" and command[0] == "npx":
        npx = shutil.which("npx.cmd")
        if not npx:
            raise RuntimeError("npx.cmd not found.")
        command[0] = npx

    print("\n>", " ".join(command))

    subprocess.run(
        command,
        cwd=ROOT,
        check=True,
        text=True
    )