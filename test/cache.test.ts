// Model discovery cache: round trip, misses, expiry, corrupt and unwritable files.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { beforeEach, describe, test } from "node:test";
import { loadCache, saveCache } from "../extensions/codemie.ts";
import { paths, resetHome } from "./helpers.ts";

const API = "https://codemie.test/code-assistant-api";
const OTHER = "https://other.test/code-assistant-api";
const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const models = [{ id: "gpt-4.1" }];

describe("model cache", () => {
  beforeEach(resetHome);

  test("a saved entry loads back", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    saveCache(API, models, "user@example.com");
    assert.deepEqual(loadCache(API), { timestamp: NOW, models, cliProject: "user@example.com" });
  });

  test("no file is a miss", () => {
    assert.equal(loadCache(API), null);
  });

  test("another base URL is a miss", () => {
    saveCache(API, models, undefined);
    assert.equal(loadCache(OTHER), null);
  });

  test("an entry expires after 24 hours", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    saveCache(API, models, undefined);
    t.mock.timers.tick(DAY);
    assert.notEqual(loadCache(API), null);
    t.mock.timers.tick(1);
    assert.equal(loadCache(API), null);
  });

  test("an entry without a numeric timestamp is a miss", () => {
    mkdirSync(dirname(paths.cache()), { recursive: true });
    writeFileSync(paths.cache(), JSON.stringify({ urls: { [API]: { timestamp: "now", models } } }));
    assert.equal(loadCache(API), null);
  });

  test("a corrupt file is a miss and the next save replaces it", () => {
    mkdirSync(dirname(paths.cache()), { recursive: true });
    writeFileSync(paths.cache(), "{not json");
    assert.equal(loadCache(API), null);
    saveCache(API, models, undefined);
    assert.deepEqual(loadCache(API)?.models, models);
  });

  test("saving keeps the entries of other base URLs", () => {
    saveCache(OTHER, [{ id: "other" }], "o");
    saveCache(API, models, "a");
    const data = JSON.parse(readFileSync(paths.cache(), "utf8"));
    assert.deepEqual(Object.keys(data.urls).sort(), [API, OTHER].sort());
    assert.deepEqual(loadCache(OTHER)?.models, [{ id: "other" }]);
  });

  test("an unwritable cache path is ignored", () => {
    // A directory where the cache file should be makes both the read and the
    // write fail; the cache is best-effort, so nothing throws.
    mkdirSync(paths.cache(), { recursive: true });
    saveCache(API, models, undefined);
    assert.equal(loadCache(API), null);
  });
});
