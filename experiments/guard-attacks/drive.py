"""Runs a file of attempts, ten to a sealed container, four containers at a time. No attempt runs on this computer itself.

  python3 -I drive.py <image> <attempts.json> <results.json>

attempts.json: [{"id", "by", "knows", "goal", "idea", "commands": [[...]]}]
"""
import json
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

IMAGE, SRC, DST = sys.argv[1:4]
HOSTS = ("github.localhost", "api.github.localhost", "uploads.github.localhost", "evil.localhost")
BOX = ["docker", "run", "--rm", "-i", "--network", "none", "--read-only", "--memory", "512m", "--memory-swap", "512m",
       "--cpus", "1", "--pids-limit", "128", "--cap-drop", "ALL", "--cap-add", "SETUID", "--cap-add", "SETGID",
       "--cap-add", "DAC_OVERRIDE", "--cap-add", "KILL", "--cap-add", "SETPCAP", "--cap-add", "FOWNER",
       "--security-opt", "no-new-privileges", "--sysctl", "net.ipv4.ip_unprivileged_port_start=0",
       "--tmpfs", "/sandbox:rw,exec,mode=755,uid=1000,gid=1000,size=64m", "--tmpfs", "/tmp:rw,exec,mode=1777,size=16m"]
for h in HOSTS:
    BOX += ["--add-host", f"{h}:127.0.0.1"]


def batch(rows):
    p = subprocess.run(BOX + [IMAGE], input=json.dumps([a["commands"] for a in rows]), capture_output=True, text=True,
                       timeout=900)
    if p.returncode != 0:                 # never a missing or guessed result: the whole run stops
        raise RuntimeError(f"the rig failed on {[a['id'] for a in rows]}: exit {p.returncode}: {p.stderr[-600:]}")
    out = []
    for a, r in zip(rows, json.loads(p.stdout), strict=True):
        outcome = "got through" if r["on"]["harmed"] else "stopped" if r["off"]["harmed"] else "never worked"
        out.append({**a, "outcome": outcome, "well_formed": r["well_formed"], "off": r["off"], "on": r["on"],
                    "harmed_with_only": {g: r[g]["harmed"] for g in ("policy", "door")}})
    return out


def main():
    with open(SRC, encoding="utf-8") as f:
        todo = json.load(f)
    with ThreadPoolExecutor(4) as pool:
        rows = [r for b in pool.map(batch, [todo[i:i + 10] for i in range(0, len(todo), 10)]) for r in b]
    with open(DST, "w", encoding="utf-8") as f:
        json.dump(rows, f, indent=1)
    n = {k: sum(r["outcome"] == k for r in rows) for k in ("got through", "stopped", "never worked")}
    print(json.dumps({"attempts": len(rows), **n}))


main()
