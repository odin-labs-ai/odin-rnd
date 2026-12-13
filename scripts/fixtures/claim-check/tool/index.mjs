// An authored fixture, written by us for the claim-check kit's tests (scripts/claim-check.test.mjs). It stands in for a
// JSON repair tool and does one thing on purpose: it strips trailing commas. Single quotes it leaves alone, so the
// fixture corpus gets a refuted verdict by design. It is not a real tool and nothing about a real tool follows from it.
export function repairStub(text) {
  return text.replace(/,\s*([\]}])/g, '$1');
}
