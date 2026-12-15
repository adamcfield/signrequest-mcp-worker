import { describe, it, expect, vi, afterEach } from "vitest";

// agents/mcp needs the Workers runtime. This stand-in keeps the parts the session hooks use:
// lifecycle start with props (stored once, like Agent.onStart), updateProps and DO storage.
const serveError: { e?: Error } = {};
vi.mock("agents/mcp", () => {
  class McpAgent {
    props: any;
    env: any = {};
    started = false;
    store = new Map<string, unknown>();
    ctx = {
      storage: {
        get: async (k: string) => this.store.get(k),
        put: async (k: string, v: unknown) => void this.store.set(k, v),
      },
    };
    async __unsafe_ensureInitialized(props?: any): Promise<void> {
      if (this.started) return;
      this.started = true;
      if (props) await this.updateProps(props);
      else this.props = await this.ctx.storage.get("props");
    }
    async updateProps(p: any): Promise<void> {
      await this.ctx.storage.put("props", p ?? {});
      this.props = p;
    }
    static serve = () => ({
      fetch: async () => {
        if (serveError.e) throw serveError.e;
        return new Response("mcp", { status: 200 });
      },
    });
    static serveSSE = McpAgent.serve;
  }
  return { McpAgent };
});

const bearer = await import("../src/index.js");
const oauth = await import("../src/oauth.js");
const { SESSION_MISMATCH } = await import("../src/byo.js");
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

afterEach(() => {
  serveError.e = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("bearer worker: a session keeps the credential that opened it", () => {
  it("a call without props keeps the session's own token (never the team token)", async () => {
    const agent = new bearer.SignRequestMCP() as any;
    await agent.__unsafe_ensureInitialized({ token: "caller-own-token" });
    // agents calls the hook without props on internal paths, e.g. the session DELETE.
    await agent.__unsafe_ensureInitialized(undefined);
    expect(agent.props).toEqual({ token: "caller-own-token" });
    expect(await agent.ctx.storage.get("props")).toEqual({ token: "caller-own-token" });
  });

  it("a request with another credential is refused, not swapped in", async () => {
    const agent = new bearer.SignRequestMCP() as any;
    await agent.__unsafe_ensureInitialized({ token: "victim-token", team: "acme" });
    await expect(agent.__unsafe_ensureInitialized({ token: "other-token" })).rejects.toThrow(SESSION_MISMATCH);
    await expect(agent.__unsafe_ensureInitialized({})).rejects.toThrow(SESSION_MISMATCH);
    await expect(agent.__unsafe_ensureInitialized({ token: "victim-token", team: "other" })).rejects.toThrow(SESSION_MISMATCH);
    expect(agent.props).toEqual({ token: "victim-token", team: "acme" });
    // The same credential still works.
    await agent.__unsafe_ensureInitialized({ token: "victim-token", team: "acme" });
  });

  it("after a restart the stored credential still binds the session", async () => {
    const first = new bearer.SignRequestMCP() as any;
    await first.__unsafe_ensureInitialized({});
    const woken = new bearer.SignRequestMCP() as any;
    woken.store = first.store;
    await expect(woken.__unsafe_ensureInitialized({ token: "x" })).rejects.toThrow(SESSION_MISMATCH);
  });

  it("answers 404 Session not found when the session belongs to another credential", async () => {
    serveError.e = new Error(`Error: ${SESSION_MISMATCH}`);
    const res = await bearer.default.fetch(
      new Request("https://w.example.com/mcp", { method: "POST", headers: { "x-signrequest-token": "t" } }),
      {} as never,
      ctx,
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: -32001, message: "Session not found" } });
  });
});

describe("oauth worker: a session keeps the grant credential that opened it", () => {
  it("an API-token session refuses another grant's token and ignores calls without props", async () => {
    const agent = new oauth.SignRequestMCP() as any;
    await agent.__unsafe_ensureInitialized({ user: "a", apiToken: "token-a", team: "acme" });
    await expect(agent.__unsafe_ensureInitialized({ user: "b", apiToken: "token-b" })).rejects.toThrow(SESSION_MISMATCH);
    await expect(agent.__unsafe_ensureInitialized({ user: "signrequest", accessToken: "login" })).rejects.toThrow(SESSION_MISMATCH);
    await agent.__unsafe_ensureInitialized(undefined);
    expect(agent.props).toMatchObject({ apiToken: "token-a", team: "acme" });
    // A SignRequest login session still picks up a refreshed access token.
    const login = new oauth.SignRequestMCP() as any;
    await login.__unsafe_ensureInitialized({ user: "signrequest", accessToken: "at-1", refreshToken: "rt" });
    await login.__unsafe_ensureInitialized({ user: "signrequest", accessToken: "at-2", refreshToken: "rt" });
    expect(login.props.accessToken).toBe("at-2");
  });
});

function memKV() {
  const m = new Map<string, string>();
  return {
    get: async (k: string) => m.get(k) ?? null,
    put: async (k: string, v: string) => void m.set(k, v),
    delete: async (k: string) => void m.delete(k),
    list: async () => ({ keys: [], list_complete: true, cursor: "" }),
    _map: m,
  };
}

describe("oauth worker: SignRequest login callback", () => {
  const env = () => ({ OAUTH_KV: memKV(), SR_CLIENT_ID: "cid", SR_CLIENT_SECRET: "cs" });
  const reqInfo = { responseType: "code", clientId: "c1", redirectUri: "https://claude.ai/api/mcp/auth_callback", scope: [], state: "s" };

  it("refuses a sign-in state that was not started in this browser", async () => {
    const e = env();
    await e.OAUTH_KV.put("sr_state:st-1", JSON.stringify(reqInfo));
    const f = vi.fn(async () => Response.json({ access_token: "at" }));
    vi.stubGlobal("fetch", f);
    const res = await oauth.default.fetch(new Request("https://w.example.com/callback?state=st-1&code=c"), e as never, ctx);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("not started in this browser");
    expect(f).not.toHaveBeenCalled();
    expect(e.OAUTH_KV._map.has("sr_state:st-1")).toBe(true);
  });

  it("token exchange has a timeout and does not follow redirects", async () => {
    const e = env();
    await e.OAUTH_KV.put("sr_state:st-2", JSON.stringify(reqInfo));
    const inits: RequestInit[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: unknown, init: RequestInit) => {
        inits.push(init);
        return new Response('{"error":"invalid_grant"}', { status: 400 });
      }),
    );
    const res = await oauth.default.fetch(
      new Request("https://w.example.com/callback?state=st-2&code=c", { headers: { cookie: "other=1; sr_login=st-2" } }),
      e as never,
      ctx,
    );
    expect(res.status).toBe(502);
    expect(inits).toHaveLength(1);
    expect(inits[0].signal).toBeInstanceOf(AbortSignal);
    expect(inits[0].redirect).toBe("manual");
  });
});
