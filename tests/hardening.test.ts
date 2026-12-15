import { describe, it, expect, vi, afterEach } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { readFileSync } from "node:fs";
import { SignRequestClient } from "../src/signrequest.js";
import { registerTools } from "../src/tools.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function capture(body: unknown = {}, status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  });
  vi.stubGlobal("fetch", f);
  return calls;
}

function tools(opts: Parameters<typeof registerTools>[2] = {}) {
  const map = new Map<string, (a: any) => Promise<any>>();
  const server = { registerTool: (name: string, _c: unknown, h: any) => void map.set(name, h) } as unknown as McpServer;
  registerTools(server, new SignRequestClient({ token: "t", maxRetries: 0 }), opts);
  return map;
}

describe("client path ids", () => {
  it("client refuses ids that would leave the API path", async () => {
    const calls = capture();
    const c = new SignRequestClient({ token: "t", maxRetries: 0 });
    for (const bad of ["..", ".", ""]) {
      await expect(Promise.resolve().then(() => c.getDocument(bad))).rejects.toThrow(/Invalid id/);
    }
    await c.getEvent("../api-tokens");
    await c.deleteDocument("x/../../teams/acme");
    await c.getDocument("a?b#c");
    const paths = calls.map((x) => new URL(x.url).pathname + new URL(x.url).search);
    expect(paths).toEqual([
      "/api/v1/events/..%2Fapi-tokens/",
      "/api/v1/documents/x%2F..%2F..%2Fteams%2Facme/",
      "/api/v1/documents/a%3Fb%23c/",
    ]);
  });

  it("a traversal id through a tool never reaches the API token list", async () => {
    const calls = capture({ results: [{ key: "secret-key-value" }] });
    const r = await tools().get("signrequest_get_event")!({ uuid: ".." });
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe("client transport", () => {
  it("client never follows redirects", async () => {
    const calls = capture();
    await new SignRequestClient({ token: "t" }).listTeams();
    expect(calls[0].init.redirect).toBe("manual");
  });

  it("caps a long Retry-After", async () => {
    vi.useFakeTimers();
    let n = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => (n++ === 0 ? new Response("", { status: 429, headers: { "retry-after": "3600" } }) : Response.json({ ok: true }))),
    );
    const p = new SignRequestClient({ token: "t", maxRetries: 1 }).listTeams();
    await vi.advanceTimersByTimeAsync(25_000);
    await expect(p).resolves.toEqual({ ok: true });
  });

  it("an invalid retry count does not retry forever", async () => {
    let n = 0;
    vi.stubGlobal("fetch", vi.fn(async () => (++n < 20 ? new Response("down", { status: 503 }) : Response.json({}))));
    const c = new SignRequestClient({ token: "t", maxRetries: Number("abc"), backoffBaseMs: 1 });
    vi.spyOn(Math, "random").mockReturnValue(0);
    await expect(c.listTeams()).rejects.toMatchObject({ status: 503 });
    expect(n).toBe(4);
  });
});

describe("tool fixes", () => {
  it("get_signed_pdf returns the signing log URL, not the object", async () => {
    capture({ uuid: "d1", name: "n", status: "si", pdf: "https://p", signing_log: { pdf: "https://log", security_hash: "h" } });
    const r = await tools().get("signrequest_get_signed_pdf")!({ uuid: "d1" });
    expect(JSON.parse(r.content[0].text)).toMatchObject({ signed_pdf_url: "https://p", signing_log_url: "https://log" });
  });

  it("delete_document and cancel offer a dry run that changes nothing", async () => {
    const calls = capture({ uuid: "d1", name: "n", status: "se" });
    const t = tools();
    const del = await t.get("signrequest_delete_document")!({ uuid: "d1", dry_run: true });
    const can = await t.get("signrequest_cancel")!({ uuid: "s1", dry_run: true });
    expect(JSON.parse(del.content[0].text)).toMatchObject({ dry_run: true, would_delete: { uuid: "d1" } });
    expect(JSON.parse(can.content[0].text)).toMatchObject({ dry_run: true });
    expect(calls.map((c) => c.init.method)).toEqual(["GET", "GET"]);
  });
});

describe("dependencies", () => {
  it("pins the auth-critical OAuth provider exactly", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
    expect(pkg.dependencies["@cloudflare/workers-oauth-provider"]).toMatch(/^\d+\.\d+\.\d+$/);
    expect(lock.packages[""].dependencies["@cloudflare/workers-oauth-provider"]).toBe(pkg.dependencies["@cloudflare/workers-oauth-provider"]);
  });
});
