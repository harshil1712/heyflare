import { describe, it, expect, vi, afterEach } from "vitest";
import { testEnv, seedUser, seedMailbox, seedDomain, insertSession, api } from "./helpers";

type Route = (url: string, init: any) => { result: any; status?: number };

/** Stub global fetch: URL-matched Cloudflare API routes; unmatched fails loudly. */
function cfFetch(routes: Record<string, Route>, extra?: Route) {
  const calls: { url: string; init: any }[] = [];
  vi.stubGlobal("fetch", async (input: any, init: any = {}) => {
    const url = String(input.url ?? input);
    calls.push({ url, init });
    const key = Object.keys(routes).find((k) => url.includes(k));
    const handler = key ? routes[key] : extra;
    if (!handler) return Response.json({ success: false, errors: [{ message: `unmocked ${url}` }] }, { status: 500 });
    const { result, status = 200 } = handler(url, init);
    return Response.json({ success: status < 300, result, errors: status >= 300 ? [{ message: "err" }] : undefined }, { status });
  });
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

const ZONE = { id: "zone1", name: "example.com", status: "active", type: "full" };

async function setup() {
  const env = testEnv();
  env.CF_API_TOKEN = "tok";
  env.WORKER_NAME = "heyflare";
  const user = await seedUser();
  const sid = await insertSession(user.id);
  return { env, user, sid };
}

describe("domain catch-all guard", () => {
  const baseRoutes: Record<string, Route> = {
    "/zones?name=": () => ({ result: [ZONE] }),
    "/email/routing/enable": () => ({ result: { enabled: true, status: "ready" } }),
    "/email/routing/dns": () => ({ result: [] }),
    "/email/routing\": " : () => ({ result: { enabled: true, status: "ready" } }),
    "/dns-query": () => ({ result: { Answer: [] } }),
  };

  it("does not overwrite an enabled catch-all pointing elsewhere", async () => {
    const { env, sid } = await setup();
    let putCatchAll = 0;
    cfFetch(
      {
        ...baseRoutes,
        "/rules/catch_all": (url, init) => {
          if (init.method === "PUT") putCatchAll++;
          return { result: { enabled: true, matchers: [{ type: "all" }], actions: [{ type: "worker", value: ["other-worker"] }] } };
        },
      },
      () => ({ result: { enabled: true, status: "ready" } })
    );
    const r = await api(sid, "/domains", { method: "POST", body: JSON.stringify({ name: "example.com", confirm: true }) });
    const d = await r.json<any>();
    expect(putCatchAll).toBe(0);
    expect(d.routing).toBe("unconfigured");
    expect(d.error).toContain("other-worker");
    const row = await env.DB.prepare(`SELECT routing FROM domains WHERE id = ?`).bind(d.id).first<any>();
    expect(row.routing).toBe("unconfigured");
  });

  it("takes over with take_over_catch_all", async () => {
    const { sid } = await setup();
    let putCatchAll = 0;
    cfFetch(
      {
        ...baseRoutes,
        "/rules/catch_all": (url, init) => {
          if (init.method === "PUT") {
            putCatchAll++;
            return { result: { enabled: true, matchers: [{ type: "all" }], actions: [{ type: "worker", value: ["heyflare"] }] } };
          }
          return { result: { enabled: true, matchers: [{ type: "all" }], actions: [{ type: "forward", value: ["elsewhere@x.com"] }] } };
        },
      },
      () => ({ result: { enabled: true, status: "ready" } })
    );
    const r = await api(sid, "/domains", { method: "POST", body: JSON.stringify({ name: "example.com", confirm: true, take_over_catch_all: true }) });
    const d = await r.json<any>();
    expect(putCatchAll).toBe(1);
    expect(d.routing).toBe("enabled");
    expect(d.error).toBeNull();
  });

  it("replaces a disabled catch-all without asking", async () => {
    const { sid } = await setup();
    cfFetch(
      {
        ...baseRoutes,
        "/rules/catch_all": (url, init) =>
          init.method === "PUT"
            ? { result: { enabled: true, actions: [{ type: "worker", value: ["heyflare"] }] } }
            : { result: { enabled: false, actions: [{ type: "forward", value: ["x@y.com"] }] } },
      },
      () => ({ result: { enabled: true, status: "ready" } })
    );
    const d = await (await api(sid, "/domains", { method: "POST", body: JSON.stringify({ name: "example.com", confirm: true }) })).json<any>();
    expect(d.routing).toBe("enabled");
  });
});

describe("POST /domains/:id/mailboxes", () => {
  it("creates a literal rule when the catch-all doesn't reach us", async () => {
    const { user, sid } = await setup();
    const d = await seedDomain(user.id, "example.com", { zoneId: "zone1" });
    let created: any = null;
    cfFetch({
      "/routing/rules?": () => ({ result: [] }),
      "/rules/catch_all": () => ({ result: { enabled: true, actions: [{ type: "forward", value: ["old@x.com"] }] } }),
      "/routing/rules": (url, init) => {
        if (init.method === "POST") {
          created = JSON.parse(init.body);
          return { result: {} };
        }
        return { result: [] };
      },
    });
    const r = await api(sid, `/domains/${d.id}/mailboxes`, { method: "POST", body: JSON.stringify({ local_part: "hello" }) });
    const j = await r.json<any>();
    expect(j.mailbox.email).toBe("hello@example.com");
    expect(j.warning).toBeNull();
    expect(created.matchers).toEqual([{ type: "literal", field: "to", value: "hello@example.com" }]);
    expect(created.actions).toEqual([{ type: "worker", value: ["heyflare"] }]);
  });

  it("warns when a rule already routes the address elsewhere", async () => {
    const { user, sid } = await setup();
    const d = await seedDomain(user.id, "example.com", { zoneId: "zone1" });
    cfFetch({
      "/routing/rules?": () => ({
        result: [{ enabled: true, matchers: [{ type: "literal", field: "to", value: "hello@example.com" }], actions: [{ type: "forward", value: ["other@x.com"] }] }],
      }),
      "/rules/catch_all": () => ({ result: { enabled: false, actions: [] } }),
    });
    const r = await api(sid, `/domains/${d.id}/mailboxes`, { method: "POST", body: JSON.stringify({ local_part: "hello" }) });
    const j = await r.json<any>();
    expect(j.mailbox.email).toBe("hello@example.com");
    expect(j.warning).toContain("other@x.com");
  });

  it("still creates the mailbox when the API fails", async () => {
    const { user, sid } = await setup();
    const d = await seedDomain(user.id, "example.com", { zoneId: "zone1" });
    cfFetch({}, () => ({ result: null, status: 500 }));
    const r = await api(sid, `/domains/${d.id}/mailboxes`, { method: "POST", body: JSON.stringify({ local_part: "hi" }) });
    const j = await r.json<any>();
    expect(j.mailbox.email).toBe("hi@example.com");
    expect(j.warning).toBeTruthy();
  });
});

describe("catch-all read and rule ordering", () => {
  const baseRoutes: Record<string, Route> = {
    "/zones?name=": () => ({ result: [ZONE] }),
    "/email/routing/enable": () => ({ result: { enabled: true, status: "ready" } }),
    "/email/routing/dns": () => ({ result: [] }),
    '/email/routing": ': () => ({ result: { enabled: true, status: "ready" } }),
    "/dns-query": () => ({ result: { Answer: [] } }),
  };
  it("catch-all read failure changes nothing", async () => {
    const { sid } = await setup();
    let putCatchAll = 0;
    cfFetch(
      {
        ...baseRoutes,
        "/rules/catch_all": (url, init) => {
          if (init.method === "PUT") {
            putCatchAll++;
            return { result: {} };
          }
          return { result: null, status: 500 }; // the read itself fails
        },
      },
      () => ({ result: { enabled: true, status: "ready" } })
    );
    const d = await (await api(sid, "/domains", { method: "POST", body: JSON.stringify({ name: "example.com", confirm: true }) })).json<any>();
    expect(putCatchAll).toBe(0);
    expect(d.status).toBe("error");
    expect(d.routing).not.toBe("enabled");
  });

  it("active domain with foreign catch-all returns a notice", async () => {
    const { sid } = await setup();
    cfFetch(
      {
        ...baseRoutes,
        "/rules/catch_all": () => ({ result: { enabled: true, matchers: [{ type: "all" }], actions: [{ type: "forward", value: ["old@elsewhere.com"] }] } }),
        "/routing/rules?": () => ({ result: [{ enabled: true, matchers: [{ type: "literal", field: "to", value: "me@example.com" }], actions: [{ type: "worker", value: ["heyflare"] }] }] }),
      },
      () => ({ result: { enabled: true, status: "ready" } })
    );
    const d = await (await api(sid, "/domains", { method: "POST", body: JSON.stringify({ name: "example.com", confirm: true }) })).json<any>();
    expect(d.status).toBe("active");
    expect(d.routing).toBe("enabled");
    expect(d.notice).toContain("old@elsewhere.com");
  });

  it("first matching rule by priority wins", async () => {
    const { user, sid } = await setup();
    const d = await seedDomain(user.id, "example.com", { zoneId: "zone1" });
    cfFetch({
      "/routing/rules?": () => ({
        result: [
          { enabled: true, priority: 30, matchers: [{ type: "literal", field: "to", value: "hi@example.com" }], actions: [{ type: "forward", value: ["loser@x.com"] }] },
          { enabled: true, priority: 5, matchers: [{ type: "literal", field: "to", value: "hi@example.com" }], actions: [{ type: "forward", value: ["winner@x.com"] }] },
        ],
      }),
      "/rules/catch_all": () => ({ result: { enabled: false, actions: [] } }),
    });
    const j = await (await api(sid, `/domains/${d.id}/mailboxes`, { method: "POST", body: JSON.stringify({ local_part: "hi" }) })).json<any>();
    expect(j.warning).toContain("winner@x.com");
    expect(j.warning).not.toContain("loser@x.com");
  });
});
