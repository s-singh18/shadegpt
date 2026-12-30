#!/usr/bin/env python3
"""Delete the localnet's preloaded copies of circuits that have been rebuilt since.

`arcium localnet` writes each circuit to artifacts/<name>_raw_circuit_<part>.json once and never refreshes it.
After a rebuild the validator starts with the old bytes: setup fails with InvalidComputationDefinition, or the
nodes run the old circuit. Run this before starting a localnet; it writes the missing copies again.
"""
import base64, glob, json, os, re

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
HEADER = 9  # account discriminator and bump
parts = {}
for f in glob.glob("artifacts/*_raw_circuit_*.json"):
    name, i = re.fullmatch(r"artifacts/(.+)_raw_circuit_(\d+)\.json", f).groups()
    parts.setdefault(name, {})[int(i)] = f
for name, files in sorted(parts.items()):
    built = f"build/{name}.arcis"
    if not os.path.exists(built):
        continue
    copy = b"".join(base64.b64decode(json.load(open(files[i]))["account"]["data"][0])[HEADER:] for i in sorted(files))
    if copy != open(built, "rb").read():
        print(f"{name}: the preloaded copy is out of date, deleting it")
        for f in files.values():
            os.remove(f)
