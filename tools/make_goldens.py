#!/usr/bin/env python3
"""
Regenerate the Python golden outputs that web/test/parity.mjs compares
against. Run from anywhere; writes into web/test/golden/<variant>/.

Each variant is one flag combination under parity test. Adding a flag to
the analysis? Add a variant here and assert it in parity.mjs.
"""

import os
import shutil
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

CTX = ["--steps", "demo/steps.csv", "--workouts", "demo/workouts.csv",
       "--context", "demo/daily.csv"]
VARIANTS = {
    "plain": [],                       # hr + cal only
    "default": CTX,                    # with motion filter + context
    "controls": CTX + ["--controls"],  # + context covariates in the ridge
}


def main():
    demo_dir = os.path.join(ROOT, "demo")
    subprocess.run([sys.executable, os.path.join(ROOT, "make_demo.py")],
                   cwd=ROOT, check=True, stdout=subprocess.DEVNULL)
    # keep the web demo assets in lockstep with the goldens
    web_demo = os.path.join(ROOT, "web", "public", "demo")
    os.makedirs(web_demo, exist_ok=True)
    for f in os.listdir(demo_dir):
        shutil.copy(os.path.join(demo_dir, f), web_demo)
    for name, flags in VARIANTS.items():
        out = os.path.join(ROOT, "web", "test", "golden", name)
        os.makedirs(out, exist_ok=True)
        subprocess.run(
            [sys.executable, os.path.join(ROOT, "whoops.py"),
             "--hr", os.path.join(demo_dir, "hr.csv"),
             "--cal", os.path.join(demo_dir, "calendar_events.json"),
             "--no-color", "--out-dir", out, *flags],
            cwd=ROOT, check=True, stdout=subprocess.DEVNULL)
        print(f"golden[{name}] -> {os.path.relpath(out, ROOT)}")


if __name__ == "__main__":
    main()
