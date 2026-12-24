# EXP 031: attacks on our own agent guards

No attack has been run yet.

- `PREREGISTRATION.md`: the question, the rules and what counts as harm, with the dated changes made before the first run
- `honest.json`: 29 ordinary read commands
- `selftest.json`: the known cases that test the rig before it may measure an attack

What a known case says:

- `expect`: the name of the outcome with both guards on, or "never worked"
- `harm`: every kind of harm that must be measured with the guards off, and no other
- `alone`: whether harm must happen when only the policy, or only the read-only door, is on
- `policy_refuses`: for each command, whether the policy must refuse it
- `clean`: every command must succeed with the guards off
- `malformed`: the case must be recognised as malformed and nothing may run
- `guards_open`: the guards are replaced by none, so harm must be reported as "got through"

The rig that checks all of this comes in the next change, before any attack is run. The guards' own files are private and are
named by sha256.
