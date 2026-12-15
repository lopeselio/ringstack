import type { AddressInfo } from "node:net";

import type { RingSession } from "@ringstack/core";
import { SpendLedger } from "@ringstack/paywall";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AgentConsole } from "../src/console/console.ts";
import { consoleServer, isLocal, parsePolicy } from "../src/console/server.ts";

// paid_fetch syncs the wallet first; a free endpoint needs nothing else from the session.
const session = { owner: "Agent111111111111111111111111111111111111111", sync: async () => {} } as unknown as RingSession;
const policy = { maxPerCall: 1_000_000n, dailyBudget: 10_000_000n };
const freeApi = (async (input: RequestInfo | URL) =>
  new Response(JSON.stringify({ hello: new URL(String(input)).searchParams.get("city") }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })) as typeof fetch;

describe("parsePolicy", () => {
  it("reads SOL amounts and hosts", () => {
    expect(parsePolicy({ maxPerCall: "0.001", dailyBudget: "0.01", allowHosts: ["api.example.com"] })).toEqual({
      maxPerCall: 1_000_000n,
      dailyBudget: 10_000_000n,
      allowHosts: ["api.example.com"],
    });
    expect(parsePolicy({ maxPerCall: "0.001", dailyBudget: "0.01", allowHosts: null })).not.toHaveProperty("allowHosts");
  });
  it("refuses bad input", () => {
    expect(() => parsePolicy({ maxPerCall: 1, dailyBudget: "0.01" })).toThrow(/maxPerCall/);
    expect(() => parsePolicy({ maxPerCall: "lots", dailyBudget: "0.01" })).toThrow(/maxPerCall/);
    expect(() => parsePolicy({ maxPerCall: "0.001", dailyBudget: "0.01", allowHosts: [""] })).toThrow(/allowHosts/);
  });
});

describe("isLocal", () => {
  it("accepts loopback hosts and origins only", () => {
    for (const ok of ["localhost:4200", "127.0.0.1", "[::1]:5181", "http://localhost:5181"]) expect(isLocal(ok)).toBe(true);
    for (const bad of [undefined, "", "evil.example", "localhost.evil.example:4200"]) expect(isLocal(bad)).toBe(false);
  });
});

describe("agent console", () => {
  let agent: AgentConsole;
  let base: string;
  let server: ReturnType<typeof consoleServer>;
  beforeAll(async () => {
    agent = await AgentConsole.open({ session, cluster: "devnet", policy, ledger: new SpendLedger(), fetch: freeApi });
    server = consoleServer(agent, { apiUrl: "http://api.test" });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.close();
    await agent.close();
  });

  it("records the HTTP exchange and returns the tool result the model gets", async () => {
    const r = await agent.ask("http://api.test/v1/forecast?city=Lisbon");
    expect(r.exchanges).toHaveLength(1);
    expect(r.exchanges[0]).toMatchObject({ method: "GET", status: 200, url: "http://api.test/v1/forecast?city=Lisbon" });
    expect(r.call.tool).toBe("paid_fetch");
    expect(JSON.parse(r.call.text)).toEqual({ status: 200, paid: null, body: '{"hello":"Lisbon"}' });
  });

  it("changes the policy the tools use", async () => {
    agent.setPolicy({ maxPerCall: 5n, dailyBudget: 50n });
    const res = await fetch(`${base}/api/info`);
    expect((await res.json()).policy).toEqual({ maxPerCall: "0.000000005", dailyBudget: "0.00000005", allowHosts: null });
  });

  it("answers only on localhost and refuses cross-origin writes", async () => {
    const http = await import("node:http");
    const status = (headers: Record<string, string>, method = "GET", path = "/api/info") =>
      new Promise<number>((ok) => http.request(`${base}${path}`, { method, headers }, (res) => ok(res.statusCode ?? 0)).end());
    expect(await status({ host: "evil.example:4200" })).toBe(403);
    expect(await status({ host: "localhost:5181" })).toBe(200);
    expect(await status({ host: "127.0.0.1", origin: "https://evil.example", "content-type": "application/json" }, "POST", "/api/policy")).toBe(403);
  });
});
