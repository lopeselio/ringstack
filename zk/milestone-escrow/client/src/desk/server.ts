/**
 * JSON API for the escrow desk (desk.ts). Listens on localhost: it holds every
 * party's key, so it must not be reachable from other machines.
 *
 *   GET  /api/info                                    network, program, people
 *   GET  /api/status[?refresh=1]                      balances, the escrow, the log, what's running
 *   POST /api/deposit  {lamports}                     funder: public wallet → private balance
 *   POST /api/escrow   {amount, tranche, threshold, minutes}
 *   POST /api/release  {approvers: ["a","c"], builder: "funder" | "payee"}
 *   POST /api/refund
 *
 * A program refusal is an answer (200, ok: false, code), not an error: the
 * page is there to show them.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { APPROVER_IDS, DeskError, type ApproverId, type EscrowDesk } from "./desk.ts";

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
};

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 16_000) throw new DeskError("request body too large", 413);
    chunks.push(c as Buffer);
  }
  if (size === 0) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error();
    return v as Record<string, unknown>;
  } catch {
    throw new DeskError("body must be a JSON object");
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

const lamports = (v: unknown, name: string): bigint => {
  const s = String(v ?? "");
  if (!/^\d{1,15}$/.test(s)) throw new DeskError(`${name} must be a whole number of lamports`);
  return BigInt(s);
};

type Handler = (url: URL, body: () => Promise<Record<string, unknown>>) => unknown;

export function deskServer(desk: EscrowDesk): Server {
  const routes: [method: string, path: string, handler: Handler][] = [
    ["GET", "/api/info", () => desk.info()],
    ["GET", "/api/status", (url) => desk.status(url.searchParams.get("refresh") === "1")],
    ["POST", "/api/deposit", async (_u, b) => desk.deposit(lamports((await b())["lamports"], "lamports"))],
    [
      "POST",
      "/api/escrow",
      async (_u, b) => {
        const body = await b();
        return desk.create({
          amount: lamports(body["amount"], "amount"),
          tranche: lamports(body["tranche"], "tranche"),
          threshold: Number(body["threshold"]),
          minutes: Number(body["minutes"]),
        });
      },
    ],
    [
      "POST",
      "/api/release",
      async (_u, b) => {
        const body = await b();
        const approvers = body["approvers"];
        if (!Array.isArray(approvers) || approvers.some((a) => !APPROVER_IDS.includes(a as ApproverId))) {
          throw new DeskError('approvers must be a list of "a", "b" and "c"');
        }
        const builder = body["builder"] ?? "funder";
        if (builder !== "funder" && builder !== "payee") throw new DeskError('builder must be "funder" or "payee"');
        return desk.release({ approvers: approvers as ApproverId[], builder });
      },
    ],
    ["POST", "/api/refund", () => desk.refund()],
  ];

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://desk");
    try {
      if (!isLocal(req.headers.host)) throw new DeskError("the desk only answers on localhost", 403);
      if (req.method !== "GET" && req.headers.origin !== undefined && !isLocal(req.headers.origin)) {
        throw new DeskError("cross-origin requests are refused", 403);
      }
      const route = routes.find(([m, p]) => m === req.method && p === url.pathname);
      if (!route) return json(res, 404, { error: "not found" });
      if (req.method === "POST" && req.headers["content-length"] !== "0" && req.headers["content-length"] !== undefined) {
        if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) throw new DeskError("send application/json", 415);
      }
      json(res, 200, await route[2](url, () => readJson(req)));
    } catch (e) {
      const err = e as Error;
      if (err instanceof DeskError) json(res, err.status, { error: err.message });
      else {
        console.error(JSON.stringify({ msg: "request failed", path: url.pathname, error: err.message }));
        json(res, 500, { error: err.message });
      }
    }
  });
}
