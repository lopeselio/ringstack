/**
 * JSON API for the agent console (console.ts). Listens on localhost by default: it
 * acts with the agent's wallet key, so it must not be reachable from other machines.
 *
 *   GET  /api/info                        agent address, cluster, the paid API to try, policy
 *   GET  /api/wallet                      the wallet_balance tool
 *   GET  /api/spending                    the spending tool
 *   POST /api/ask      {url}              the paid_fetch tool, with its HTTP exchanges
 *   POST /api/policy   {maxPerCall, dailyBudget, allowHosts}   SOL amounts; allowHosts: string[] | null
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { toBaseUnits } from "@ringstack/core";
import type { SpendPolicy } from "@ringstack/paywall";

import { sol } from "../config.ts";
import type { AgentConsole, ToolCall } from "./console.ts";

export class ConsoleError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
};

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 16_000) throw new ConsoleError("request body too large", 413);
    chunks.push(c as Buffer);
  }
  if (size === 0) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error();
    return v as Record<string, unknown>;
  } catch {
    throw new ConsoleError("body must be a JSON object");
  }
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Host (or Origin) names only this machine: a DNS-rebound page carries its own hostname and is refused. */
export function isLocal(hostOrOrigin: string | undefined): boolean {
  if (!hostOrOrigin) return false;
  try {
    const u = new URL(hostOrOrigin.includes("://") ? hostOrOrigin : `http://${hostOrOrigin}`);
    return LOCAL_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

export const policyView = (p: SpendPolicy) => ({
  maxPerCall: sol(p.maxPerCall),
  dailyBudget: sol(p.dailyBudget),
  allowHosts: p.allowHosts ?? null,
});

/** Parse a policy update (SOL amounts as strings). */
export function parsePolicy(body: Record<string, unknown>): SpendPolicy {
  const amount = (name: string) => {
    const v = body[name];
    if (typeof v !== "string") throw new ConsoleError(`${name} must be a SOL amount as a string`);
    try {
      return toBaseUnits(v.trim(), 9);
    } catch {
      throw new ConsoleError(`${name} must be a SOL amount like 0.001`);
    }
  };
  const hosts = body["allowHosts"];
  if (hosts !== null && hosts !== undefined && (!Array.isArray(hosts) || !hosts.every((h) => typeof h === "string" && h.trim() !== ""))) {
    throw new ConsoleError("allowHosts must be a list of hosts, or null for any host");
  }
  return {
    maxPerCall: amount("maxPerCall"),
    dailyBudget: amount("dailyBudget"),
    ...(Array.isArray(hosts) ? { allowHosts: hosts.map((h: string) => h.trim()) } : {}),
  };
}

const parsed = (call: ToolCall) => {
  try {
    return { call, data: JSON.parse(call.text) as unknown };
  } catch {
    return { call, data: null };
  }
};

type Handler = (body: () => Promise<Record<string, unknown>>) => unknown;

export function consoleServer(agent: AgentConsole, { apiUrl }: { apiUrl: string }): Server {
  const routes: [method: string, path: string, handler: Handler][] = [
    ["GET", "/api/info", () => ({ address: agent.session.owner, cluster: agent.cluster, apiUrl, policy: policyView(agent.policy) })],
    ["GET", "/api/wallet", async () => parsed(await agent.tool("wallet_balance"))],
    ["GET", "/api/spending", async () => parsed(await agent.tool("spending"))],
    [
      "POST",
      "/api/ask",
      async (b) => {
        const url = (await b())["url"];
        if (typeof url !== "string" || !/^https?:\/\//.test(url)) throw new ConsoleError("url must be an http(s) URL");
        const r = await agent.ask(url);
        return { ...r, ...parsed(r.call) };
      },
    ],
    [
      "POST",
      "/api/policy",
      async (b) => {
        agent.setPolicy(parsePolicy(await b()));
        return policyView(agent.policy);
      },
    ],
  ];

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://console");
    try {
      // Acts with the agent's key: only requests addressed to this machine, and writes only from local pages.
      if (!isLocal(req.headers.host)) throw new ConsoleError("the console only answers on localhost", 403);
      if (req.method !== "GET" && req.headers.origin !== undefined && !isLocal(req.headers.origin)) {
        throw new ConsoleError("cross-origin requests are refused", 403);
      }
      const route = routes.find(([m, p]) => m === req.method && p === url.pathname);
      if (!route) return json(res, 404, { error: "not found" });
      if (req.method === "POST" && !String(req.headers["content-type"] ?? "").startsWith("application/json")) {
        throw new ConsoleError("send application/json", 415);
      }
      json(res, 200, await route[2](() => readJson(req)));
    } catch (e) {
      const err = e as Error;
      if (err instanceof ConsoleError) json(res, err.status, { error: err.message });
      else {
        console.error(JSON.stringify({ msg: "request failed", path: url.pathname, error: err.message }));
        json(res, 500, { error: err.message });
      }
    }
  });
}
