// Proves the preload isolates every test process: temporary home, clean
// CODEMIE_* environment, no real network, and the extension's files resolve
// inside the temporary home.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, test } from "node:test";
import { saveCache } from "../extensions/codemie.ts";
import { paths, resetHome } from "./helpers.ts";

const setupUrl = new URL("./setup.ts", import.meta.url).href;

describe("test/setup.ts", () => {
  test("homedir() is a fresh temporary folder", () => {
    assert.ok(homedir().startsWith(tmpdir()), `${homedir()} is not under ${tmpdir()}`);
    assert.match(basename(homedir()), /^pi-codemie-test-/);
    assert.equal(process.env.HOME, homedir());
    assert.equal(process.env.USERPROFILE, homedir());
  });

  test("no CODEMIE_* variable is set", () => {
    assert.deepEqual(
      Object.keys(process.env).filter((key) => key.startsWith("CODEMIE_")),
      [],
    );
  });

  test("an unmocked fetch fails instead of leaving the machine", async () => {
    await assert.rejects(fetch("https://codemie.lab.epam.com/"), /Unmocked fetch: https:\/\/codemie\.lab\.epam\.com\//);
  });

  test("CODEMIE_* variables from the parent environment are cleared", () => {
    const result = spawnSync(
      process.execPath,
      ["--import", setupUrl, "-e", "console.log(JSON.stringify(Object.keys(process.env).filter((k) => k.startsWith('CODEMIE_'))))"],
      { env: { ...process.env, CODEMIE_COOKIE: "leaked", CODEMIE_BASE_URL: "https://real.example" }, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "[]");
  });

  test("the run aborts when homedir() does not resolve to the temporary folder", () => {
    // Patch os.homedir before setup.ts runs, as a platform that ignores HOME
    // and USERPROFILE would behave.
    const dir = mkdtempSync(join(tmpdir(), "pi-codemie-guard-"));
    const patch = join(dir, "patch-homedir.mjs");
    writeFileSync(
      patch,
      [
        'import os from "node:os";',
        'import { syncBuiltinESMExports } from "node:module";',
        'os.homedir = () => "/not-the-temporary-home";',
        "syncBuiltinESMExports();",
      ].join("\n"),
    );
    const result = spawnSync(
      process.execPath,
      ["--import", pathToFileURL(patch).href, "--import", setupUrl, "-e", "console.log('reached')"],
      { encoding: "utf8" },
    );
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stdout, /reached/);
    assert.match(result.stderr, /homedir\(\) is \/not-the-temporary-home, expected the temporary home/);
  });
});

describe("extension paths", () => {
  test("importing the extension writes nothing", () => {
    assert.equal(existsSync(paths.pi()), false);
  });

  test("files the extension writes land in the temporary home", (t) => {
    t.after(resetHome);
    saveCache("https://codemie.test/code-assistant-api", [], undefined);
    assert.ok(existsSync(paths.cache()));
    assert.ok(paths.cache().startsWith(homedir()));
  });
});
