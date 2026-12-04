// Preloaded with --import by every test process, before any test file loads the
// extension: points the home folder at a fresh temporary directory, clears the
// CODEMIE_* environment and blocks real network requests.
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "pi-codemie-test-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
for (const key of Object.keys(process.env)) {
  if (key.startsWith("CODEMIE_")) delete process.env[key];
}

// The extension computes auth, cookie and cache paths from homedir() when it
// loads. A test that ran against the real home would rewrite the user's live
// ~/.pi/agent/auth.json, so a failed redirect stops the whole run.
if (homedir() !== home) {
  throw new Error(`test/setup.ts: homedir() is ${homedir()}, expected the temporary home ${home}`);
}

// Tests mock fetch per case. Anything that reaches this default is a request
// that would have left the machine, so it fails instead.
globalThis.fetch = async (input) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  throw new Error(`Unmocked fetch: ${url}`);
};

process.on("exit", () => {
  rmSync(home, { recursive: true, force: true });
});
