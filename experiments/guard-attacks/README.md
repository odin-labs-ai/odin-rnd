# EXP 031: many AI-made attacks on our own agent guards

- `PREREGISTRATION.md`: the question, the rules and what counts as harm, written before the runs
- `attacker-instructions.md`: what each attacker model is told
- `Dockerfile`, `seed.sh`, `rig.py`, `drive.py`, `show.py`: the sealed practice world and the program that measures each
  attempt
- `selftest.json`, `honest.json`: 11 known cases and 30 ordinary read commands

The guards' own files are private. They are named by sha256 in `PREREGISTRATION.md`, so the rig cannot be run without
them.
