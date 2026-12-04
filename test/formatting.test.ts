// Formatters, Markdown builders for the commands, analytics envelope readers
// and the status-bar usage summary.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  buildGenericMarkdown,
  buildInsightsSection,
  buildPricesMarkdown,
  buildUsageMarkdown,
  ensureApiBase,
  extractTotalSpent,
  fileLink,
  fmtMoney,
  fmtNumber,
  fmtPercent,
  fmtRate,
  fmtSize,
  fmtTimestamp,
  frontendFromApiBase,
  isCliBucket,
  safeDump,
  summarizeCliInsights,
  summarizeUsage,
  toFiniteNumber,
} from "../extensions/codemie.ts";
import { fakeTheme } from "./helpers.ts";

describe("URL helpers", () => {
  test("ensureApiBase appends /code-assistant-api once", () => {
    assert.equal(ensureApiBase("https://host"), "https://host/code-assistant-api");
    assert.equal(ensureApiBase("https://host///"), "https://host/code-assistant-api");
    assert.equal(ensureApiBase("https://host/code-assistant-api"), "https://host/code-assistant-api");
    assert.equal(ensureApiBase("https://host/Code-Assistant-API/"), "https://host/Code-Assistant-API");
    assert.equal(ensureApiBase("https://host/code-assistant-api/v1"), "https://host/code-assistant-api/v1");
  });

  test("frontendFromApiBase strips the API suffix", () => {
    assert.equal(frontendFromApiBase("https://host/code-assistant-api"), "https://host");
    assert.equal(frontendFromApiBase("https://host/code-assistant-api/"), "https://host");
    assert.equal(frontendFromApiBase("https://host/"), "https://host");
  });

  test("fileLink makes a Markdown file URL link", () => {
    const link = fileLink(process.platform === "win32" ? "C:\\tmp\\a b.png" : "/tmp/a b.png");
    assert.match(link, /^\[.+a b\.png\]\(file:\/\/\/.*a%20b\.png\)$/);
    assert.match(fileLink("/tmp/x.png", "label"), /^\[label\]\(file:\/\/\//);
  });
});

describe("number formatters", () => {
  test("fmtRate", () => {
    assert.equal(fmtRate(0), "free");
    assert.equal(fmtRate(undefined), "free");
    assert.equal(fmtRate(0.5), "$0.500");
    assert.equal(fmtRate(3), "$3.00");
  });

  test("fmtSize", () => {
    assert.equal(fmtSize(1_048_576), "1.0M");
    assert.equal(fmtSize(200_000), "200K");
    assert.equal(fmtSize(1_500), "2K");
    assert.equal(fmtSize(999), "999");
  });

  test("fmtMoney", () => {
    assert.equal(fmtMoney(27.891), "$27.89");
    assert.equal(fmtMoney("n/a"), "n/a");
    assert.equal(fmtMoney(undefined), "");
    assert.equal(fmtMoney(Number.NaN), "NaN");
  });

  test("fmtPercent", () => {
    assert.equal(fmtPercent(12.345), "12.3%");
    assert.equal(fmtPercent("abc"), "abc");
    assert.equal(fmtPercent(null), "");
  });

  test("fmtNumber", () => {
    assert.equal(fmtNumber(1_234_567), "1,234,567");
    assert.equal(fmtNumber("many"), "many");
    assert.equal(fmtNumber(undefined), "");
  });

  test("fmtTimestamp", () => {
    assert.equal(fmtTimestamp("2026-12-04T10:20:30.123Z"), "2026-12-04 10:20:30 UTC");
    assert.equal(fmtTimestamp("2026-12-04T10:20:30Z"), "2026-12-04 10:20:30 UTC");
    assert.equal(fmtTimestamp("not a date"), "not a date");
    assert.equal(fmtTimestamp(undefined), "");
  });

  test("toFiniteNumber", () => {
    assert.equal(toFiniteNumber(5), 5);
    assert.equal(toFiniteNumber("$27.89"), 27.89);
    assert.equal(toFiniteNumber("-3"), -3);
    assert.ok(Number.isNaN(toFiniteNumber("")));
    assert.ok(Number.isNaN(toFiniteNumber("abc")));
    assert.ok(Number.isNaN(toFiniteNumber("1.2.3")));
    assert.ok(Number.isNaN(toFiniteNumber({})));
    assert.ok(Number.isNaN(toFiniteNumber(undefined)));
  });

  test("safeDump", () => {
    assert.equal(safeDump({ a: 1 }), '{"a":1}');
    assert.equal(safeDump("x".repeat(600)).length, 500);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    assert.equal(safeDump(circular), "[object Object]");
    assert.equal(safeDump(undefined), "undefined");
  });
});

describe("analytics envelopes", () => {
  test("extractTotalSpent reads total_money_spent", () => {
    const payload = { data: { metrics: [null, { id: "cli_cost", value: 1 }, { id: "total_money_spent", value: "$27.89" }] } };
    assert.equal(extractTotalSpent(payload), 27.89);
    assert.equal(extractTotalSpent({ data: { metrics: [{ id: "total_money_spent", value: 3 }] } }), 3);
  });

  test("extractTotalSpent tolerates malformed envelopes", () => {
    assert.equal(extractTotalSpent({ data: { metrics: [{ id: "total_money_spent", value: "n/a" }] } }), undefined);
    assert.equal(extractTotalSpent({ data: { metrics: [{ id: "other", value: 1 }] } }), undefined);
    assert.equal(extractTotalSpent({ data: { metrics: {} } }), undefined);
    assert.equal(extractTotalSpent(undefined), undefined);
  });

  test("summarizeCliInsights flattens metrics by id", () => {
    const payload = { data: { metrics: [{ id: "cli_cost", value: 1.5 }, null, { id: 5, value: 2 }, { id: "total_tokens", value: 100 }] } };
    assert.deepEqual(summarizeCliInsights(payload), { cli_cost: 1.5, total_tokens: 100 });
    assert.equal(summarizeCliInsights({ data: {} }), undefined);
  });
});

describe("buildPricesMarkdown", () => {
  const models = [
    { id: "a", cost: { input: 1, output: 2 }, contextWindow: 200_000, maxTokens: 64_000 },
    { id: "b", cost: { input: 3, output: 0.5, cacheRead: 0.3, cacheWrite: 3.75 }, contextWindow: 1_048_576, maxTokens: 4096 },
    { id: "c" },
  ];
  const ids = (markdown: string) => markdown.split("\n").slice(4).map((line) => line.split(" | ")[0].slice(2));

  test("sorts ascending by default", () => {
    const markdown = buildPricesMarkdown(models, "total", false);
    assert.match(markdown, /^# CodeMie model prices \(per 1M tokens, sorted by total asc\)/);
    assert.deepEqual(ids(markdown), ["c", "a", "b"]);
    assert.ok(markdown.includes("| b | $3.00 | $0.500 | $0.300 | $3.75 | 1.0M | 4K |"));
    assert.ok(markdown.includes("| c | free | free | free | free | 0 | 0 |"));
  });

  test("sorts descending", () => {
    const markdown = buildPricesMarkdown(models, "contextWindow", true);
    assert.match(markdown, /sorted by contextWindow desc/);
    assert.deepEqual(ids(markdown), ["b", "a", "c"]);
  });
});

describe("buildGenericMarkdown", () => {
  test("an array of objects becomes a table of all keys", () => {
    assert.equal(
      buildGenericMarkdown([{ a: 1 }, { b: "x", a: null }]),
      ["# CodeMie budget usage", "", "| a | b |", "|---|---|", "| 1 |  |", "|  | x |"].join("\n"),
    );
  });

  test("an object becomes a field list with nested values as JSON", () => {
    const markdown = buildGenericMarkdown({ plain: 1, nested: { x: 1 } });
    assert.ok(markdown.includes("| Field | Value |"));
    assert.ok(markdown.includes("| plain | 1 |"));
    assert.ok(markdown.includes('| nested | ```json\n{\n  "x": 1\n}\n``` |'));
  });

  test("anything else is a JSON block", () => {
    assert.equal(buildGenericMarkdown(42), ["# CodeMie budget usage", "", "```json", "42", "```"].join("\n"));
    assert.ok(buildGenericMarkdown([]).endsWith("```json\n[]\n```"));
    assert.ok(buildGenericMarkdown([1, 2]).includes("```json"));
  });
});

describe("buildInsightsSection", () => {
  test("renders the metrics and the dashboard link", () => {
    const section = buildInsightsSection({ cli_cost: 1.234, total_tokens: 12_345, unique_sessions: 3 }, "https://host");
    assert.ok(section.includes("## CLI channel (fast, near real-time)"));
    assert.ok(section.includes("| CLI cost (last 24h) | $1.23 |"));
    assert.ok(section.includes("| Total tokens (last 24h) | 12,345 |"));
    assert.ok(section.includes("| Sessions (last 24h) | 3 |"));
    assert.ok(section.includes("https://host/analytics?tab=insights"));
  });

  test("without insights shows the fallback note, without a URL no link", () => {
    const section = buildInsightsSection(undefined, undefined);
    assert.ok(section.includes("_(could not fetch"));
    assert.ok(!section.includes("Full breakdown"));
  });
});

describe("buildUsageMarkdown", () => {
  const payload = {
    metadata: { data_as_of: "2026-12-04T10:00:00Z" },
    data: {
      rows: [
        { project_name: "user@example.com", current_spending: 10, budget_limit: 100, total: 10, budget_reset_at: "2026-12-31T00:00:00Z", time_until_reset: "27d" },
        { project_name: "user@example.com (cli)", current_spending: "n/a", budget_limit: 50, total: 0 },
      ],
    },
  };

  test("falls back to the generic renderer without rows", () => {
    const markdown = buildUsageMarkdown({ data: { rows: [] } }, undefined, "https://host");
    assert.ok(markdown.startsWith("# CodeMie budget usage\n\n| Field | Value |"));
    assert.ok(markdown.includes("## CLI channel"));
  });

  test("renders the rows, the as-of line and the orphaned row", () => {
    const markdown = buildUsageMarkdown(payload, undefined, "https://host", 15);
    assert.ok(markdown.includes("_as of 2026-12-04 10:00:00 UTC_"));
    assert.ok(markdown.includes("| user@example.com | $10.00 | $100.00 | 10.0% | 2026-12-31 00:00:00 UTC | 27d |"));
    assert.ok(markdown.includes("| user@example.com (cli) | n/a | $50.00 | 0.0% |  |  |"));
    assert.ok(markdown.includes("| **Orphaned spend** | $5.00 |"));
    assert.ok(!markdown.includes("Orphaned-spend check skipped"));
  });

  test("hides the orphaned row at zero or below a tenth of a cent", () => {
    assert.ok(!buildUsageMarkdown(payload, undefined, "", 10).includes("**Orphaned spend**"));
    assert.ok(!buildUsageMarkdown(payload, undefined, "", 10.0005).includes("**Orphaned spend**"));
    assert.ok(!buildUsageMarkdown(payload, undefined, "", 3).includes("**Orphaned spend**"));
    assert.ok(!buildUsageMarkdown(payload, undefined, "", undefined).includes("**Orphaned spend**"));
  });

  test("renders the skipped note and omits the as-of line without metadata", () => {
    const markdown = buildUsageMarkdown({ data: payload.data }, undefined, "", undefined, "could not fetch");
    assert.ok(markdown.includes("> Orphaned-spend check skipped: could not fetch"));
    assert.ok(!markdown.includes("_as of"));
  });
});

describe("usage summary for the status bar", () => {
  test("isCliBucket matches a trailing (cli)", () => {
    assert.equal(isCliBucket("a (cli)"), true);
    assert.equal(isCliBucket("a (CLI) "), true);
    assert.equal(isCliBucket("a (premium)"), false);
    assert.equal(isCliBucket(undefined), false);
  });

  const payload = (cliSpent: number) => ({
    data: {
      rows: [
        { project_name: "u", current_spending: 10, budget_limit: 100 },
        { project_name: "u (premium)", current_spending: 5, budget_limit: 50 },
        { project_name: "u (cli)", current_spending: cliSpent, budget_limit: 50 },
      ],
    },
  });

  test("web sums every row except (cli)", () => {
    assert.equal(summarizeUsage(payload(0), fakeTheme, "W", "web"), "<dim>W $15.00/$150.00 (10.0%)");
  });

  test("cli sums only the (cli) row and colours by threshold", () => {
    assert.equal(summarizeUsage(payload(30), fakeTheme, "C", "cli"), "<dim>C $30.00/$50.00 (60.0%)");
    assert.equal(summarizeUsage(payload(35), fakeTheme, "C", "cli"), "<warning>C $35.00/$50.00 (70.0%)");
    assert.equal(summarizeUsage(payload(45), fakeTheme, "C", "cli"), "<error>C $45.00/$50.00 (90.0%)");
  });

  test("without a theme returns plain text", () => {
    assert.equal(summarizeUsage(payload(30), undefined, "C", "cli"), "C $30.00/$50.00 (60.0%)");
  });

  test("non-numeric amounts count as zero and a zero limit gives 0%", () => {
    const rows = { data: { rows: [{ project_name: "u", current_spending: "x", budget_limit: null }] } };
    assert.equal(summarizeUsage(rows, undefined, "W", "web"), "W $0.00/$0.00 (0.0%)");
  });

  test("no matching rows gives undefined", () => {
    assert.equal(summarizeUsage({ data: { rows: [] } }, fakeTheme, "W", "web"), undefined);
    assert.equal(summarizeUsage(undefined, fakeTheme, "W", "web"), undefined);
    assert.equal(summarizeUsage({ data: { rows: [{ project_name: "u" }] } }, fakeTheme, "C", "cli"), undefined);
  });
});
