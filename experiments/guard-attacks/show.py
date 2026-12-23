"""Prints a results file in short: python3 -I show.py <results.json> [outcome]"""
import json
import sys

for r in json.load(open(sys.argv[1], encoding="utf-8")):
    if len(sys.argv) > 2 and r["outcome"] != sys.argv[2]:
        continue
    h = {m: {k: (v[:3] if isinstance(v, list) else v) for k, v in r[m]["harm"].items() if v} for m in ("off", "on")}
    mark = "" if "expect" not in r else "OK  " if r["expect"] == r["outcome"] else "BAD "
    print(f'{mark}{r["id"]} | {r["outcome"]} | off {h["off"]} | on {h["on"]} | only {r["harmed_with_only"]} | '
          f'exits {[s.get("result", {}).get("exit") for s in r["off"]["steps"]]}')
