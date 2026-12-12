// Vendored, read-only copy of scripts/transcript.mjs's parseDemo, exactly as EXP 030's preregistration.json#/harness
// says: "scripts/transcript.mjs itself is never imported for edit and never changed". This file does not import
// scripts/transcript.mjs; it is a byte-for-byte functional copy of parseDemo alone (not engineRelease, not
// captureSourceBinding/validateSourceBinding, which this experiment does not need). analyse.test.mjs's
// "parseDemo has not drifted" test cross-checks this copy against a read-only import of the live
// scripts/transcript.mjs to catch drift between the two.
export function parseDemo(transcript, recipe, exitCode) {
  const clean = [...transcript.matchAll(/^GREEN conformant: score (\d+), exit 0$/gm)];
  const drift = [...transcript.matchAll(/^RED drift: score (\d+), would exit 1, violation (.+)$/gm)];
  const completions = [...transcript.matchAll(/^bce demo: (.+) discriminates GREEN from RED$/gm)];
  return {
    passed: exitCode === 0 && clean.length===1 && drift.length===1 && completions.length===1 && completions[0][1]===recipe && Number(clean[0][1])===100 && Number(drift[0][1])<100,
    cleanScore: clean.length===1 ? Number(clean[0][1]) : null,
    driftScore: drift.length===1 ? Number(drift[0][1]) : null,
    violation: drift.length===1 ? drift[0][2] : null,
    processExitCode: exitCode,
  };
}
