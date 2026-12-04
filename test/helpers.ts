// Shared test doubles: a fake pi that records what the extension registers, fake
// command contexts, a fetch router that fails on unexpected requests, and
// builders for JWTs, credentials and the temporary home.
import { mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import extension, { saveCache, writeStoredOauth } from "../extensions/codemie.ts";

/** The mocked clock most tests start from. */
export const NOW = 1_800_000_000_000;

export type Handler = (payload: unknown, ctx: unknown) => unknown;

export interface FakePi {
  providers: Map<string, Record<string, any>>;
  registrations: { id: string; config: Record<string, any> }[];
  commands: Map<string, Record<string, any>>;
  renderers: Map<string, (...args: any[]) => any>;
  entries: { type: string; data: any }[];
  handlers: Map<string, Handler[]>;
  registerProvider(id: string, config: Record<string, any>): void;
  registerCommand(name: string, definition: Record<string, any>): void;
  registerEntryRenderer(type: string, renderer: (...args: any[]) => any): void;
  appendEntry(type: string, data: unknown): void;
  on(event: string, handler: Handler): void;
  emit(event: string, payload: unknown, ctx: unknown): Promise<void>;
}

/** A pi stand-in that records every registration; the last provider registration wins. */
export function createFakePi(): FakePi {
  const pi: FakePi = {
    providers: new Map(),
    registrations: [],
    commands: new Map(),
    renderers: new Map(),
    entries: [],
    handlers: new Map(),
    registerProvider(id, config) {
      pi.providers.set(id, config);
      pi.registrations.push({ id, config });
    },
    registerCommand(name, definition) {
      pi.commands.set(name, definition);
    },
    registerEntryRenderer(type, renderer) {
      pi.renderers.set(type, renderer);
    },
    appendEntry(type, data) {
      pi.entries.push({ type, data });
    },
    on(event, handler) {
      const list = pi.handlers.get(event) ?? [];
      list.push(handler);
      pi.handlers.set(event, list);
    },
    async emit(event, payload, ctx) {
      for (const handler of pi.handlers.get(event) ?? []) await handler(payload, ctx);
    },
  };
  return pi;
}

export type CtxMode = "tui" | "ui" | "print";

export interface FakeCtx {
  mode: string;
  hasUI: boolean;
  model?: { provider: string; id: string };
  notifications: { message: string; level: string }[];
  statuses: Map<string, string | undefined>;
  statusCalls: { key: string; value: string | undefined }[];
  ui: {
    notify(message: string, level: string): void;
    setStatus(key: string, value: string | undefined): void;
    theme: { fg(color: string, text: string): string };
  };
  modelRegistry: { getAvailable(): Record<string, any>[] };
}

/** Theme stub that makes the chosen colour visible in the output. */
export const fakeTheme = { fg: (color: string, text: string) => `<${color}>${text}` };

/**
 * A command/event context for one of pi's modes: "tui" (entries), "ui" (an RPC-like
 * mode with notify) or "print" (no UI). The model registry serves the models the
 * fake pi currently has registered, tagged with their provider id.
 */
export function createCtx(mode: CtxMode, pi: FakePi, model?: { provider: string; id: string }): FakeCtx {
  const ctx: FakeCtx = {
    mode: mode === "tui" ? "tui" : mode === "ui" ? "rpc" : "print",
    hasUI: mode !== "print",
    model,
    notifications: [],
    statuses: new Map(),
    statusCalls: [],
    ui: {
      notify(message, level) {
        ctx.notifications.push({ message, level });
      },
      setStatus(key, value) {
        ctx.statuses.set(key, value);
        ctx.statusCalls.push({ key, value });
      },
      theme: fakeTheme,
    },
    modelRegistry: {
      getAvailable() {
        return [...pi.providers.entries()].flatMap(([provider, config]) =>
          (config.models ?? []).map((m: Record<string, any>) => ({ ...m, provider })),
        );
      },
    },
  };
  return ctx;
}

export interface FetchCall {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  init: RequestInit | undefined;
}

export interface Route {
  method?: string;
  url: string | RegExp;
  respond: (call: FetchCall) => Response | Promise<Response>;
}

/**
 * Replace fetch for one test with a route table. Header names are lower-cased.
 * An unmatched request throws, and also fails the test afterwards, because the
 * code under test swallows many fetch errors.
 */
export function routeFetch(t: TestContext, routes: Route[]): { calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const unmatched: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : undefined;
    const url = request ? request.url : input instanceof URL ? input.href : String(input);
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    const headers = Object.fromEntries(new Headers(init?.headers ?? request?.headers).entries());
    const call: FetchCall = { method, url, headers, body: init?.body ?? request?.body, init };
    calls.push(call);
    const route = routes.find(
      (r) => (r.method ?? "GET") === method && (typeof r.url === "string" ? r.url === url : r.url.test(url)),
    );
    if (!route) {
      unmatched.push(`${method} ${url}`);
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }
    return route.respond(call);
  });
  t.after(() => {
    if (unmatched.length > 0) throw new Error(`Unexpected fetch: ${unmatched.join(", ")}`);
  });
  return { calls };
}

/** A JSON response with the given status and extra headers. */
export function jsonResponse(body: unknown, init: { status?: number; headers?: [string, string][] } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: [["content-type", "application/json"], ...(init.headers ?? [])],
  });
}

/** An unsigned JWT whose payload is `{ exp }`, or the given payload. */
export function makeJwt(expSeconds: number | undefined, payload: Record<string, unknown> = { exp: expSeconds }): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode(payload)}.signature`;
}

/** A credential shaped like the ones the extension stores: state in `refresh`. */
export function makeCredential({
  cookies = {},
  apiUrl = "https://codemie.test/code-assistant-api",
  expires,
  access,
  state = {},
}: {
  cookies?: Record<string, string | undefined>;
  apiUrl?: string;
  expires?: number;
  access?: string;
  state?: Record<string, unknown>;
} = {}): { refresh: string; access: string; expires: number | undefined; apiUrl: string } {
  const cookieString = Object.entries(cookies)
    .filter(([, value]) => value != null)
    .map(([key, value]) => `${key}=${value}`)
    .join(";");
  return {
    refresh: JSON.stringify({ ...state, cookies, apiUrl }),
    access: access ?? cookieString,
    expires,
    apiUrl,
  };
}

/** Set CODEMIE_* variables for one test; every CODEMIE_* variable is cleared afterwards. */
export function useEnv(t: TestContext, vars: Record<string, string>): void {
  Object.assign(process.env, vars);
  t.after(clearCodemieEnv);
}

/** Remove every CODEMIE_* variable (setup.ts starts each process without any). */
export function clearCodemieEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("CODEMIE_")) delete process.env[key];
  }
}

/** Paths inside the temporary home, matching the extension's own constants. */
export const paths = {
  pi: () => join(homedir(), ".pi"),
  auth: () => join(homedir(), ".pi", "agent", "auth.json"),
  cookie: () => join(homedir(), ".pi", "agent", "codemie-cookie.txt"),
  cache: () => join(homedir(), ".pi", "cache", "codemie-models.json"),
  images: () => join(homedir(), ".pi", "cache", "codemie-generated-images"),
};

/** Delete everything the extension wrote under the temporary home. */
export function resetHome(): void {
  rmSync(paths.pi(), { recursive: true, force: true });
}

/** Replace console[method] for one test and collect the joined arguments of each call. */
export function captureConsole(t: TestContext, method: "log" | "error"): string[] {
  const lines: string[] = [];
  t.mock.method(console, method, (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  });
  return lines;
}

/** Let pending promise chains (background discovery, status refreshes) run to completion. */
export async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

export type TimerApi = "setTimeout" | "setInterval" | "Date";

/**
 * Load the extension into a fake pi for one test: a clean temporary home (with
 * an optional stored session and model cache), the given CODEMIE_* variables,
 * mocked timers so startup discovery waits for an explicit tick, and
 * console.error captured.
 */
export function startExtension(
  t: TestContext,
  {
    env = {},
    stored,
    cache,
    apis = ["setTimeout", "setInterval"],
    pi = createFakePi(),
  }: {
    env?: Record<string, string>;
    stored?: ReturnType<typeof makeCredential>;
    cache?: { apiUrl: string; models: Record<string, unknown>[]; cliProject?: string };
    apis?: TimerApi[];
    pi?: FakePi;
  } = {},
): { pi: FakePi; errors: string[] } {
  resetHome();
  mkdirSync(dirname(paths.auth()), { recursive: true });
  if (stored) writeStoredOauth(stored);
  if (cache) saveCache(cache.apiUrl, cache.models, cache.cliProject);
  useEnv(t, env);
  t.mock.timers.enable({ apis, now: NOW });
  const errors = captureConsole(t, "error");
  extension(pi);
  return { pi, errors };
}
