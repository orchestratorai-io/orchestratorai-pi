import assert from "node:assert/strict";
import { test } from "node:test";
import preflight from "../../../runtime/preflight.cjs";

test("the Pi preflight requires stable Node 22.19+ and the exact qualified packages", () => {
  for (const node of ["20.20.0", "22.18.9", "22.19.0-rc.1"]) {
    assert.match(preflight.runtimeError(node), /Node 22\.19\.0 or newer/);
  }
  for (const node of ["22.19.0", "22.20.0", "26.13.1"]) {
    assert.equal(preflight.runtimeError(node, "1.7.0", "0.21.0"), undefined);
  }
  for (const pi of ["0.85.1", "1.7.0-rc.1", "1.7.1", "missing"]) {
    assert.match(preflight.runtimeError("22.19.0", pi), /Expected Pi CLI 1\.7\.0/);
  }
  assert.match(preflight.runtimeError("22.19.0", "1.7.0", "0.22.0"), /Expected pi-agents 0\.21\.0/);
});
