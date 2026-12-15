/**
 * JSON API for the payroll desk (desk.ts). Listens on localhost by default: it
 * acts with the treasury key, so it must not be reachable from other machines.
 *
 *   GET  /api/info                          network, treasury, team, starting CSV
 *   GET  /api/treasury                      private balance and UTXOs
 *   POST /api/treasury/split   {parts}
 *   POST /api/treasury/deposit {lamports}
 *   POST /api/plans            {csv, maxPerBatch?}      → plan + pre-flight notes
 *   GET  /api/plans                                     → plans, newest first
 *   GET  /api/plans/:id                                 → plan, run state, run log, audit
 *   POST /api/plans/:id/run    {concurrency?, crashAfter?}
 *   POST /api/plans/:id/audit                           → build the bundle
 *   POST /api/plans/:id/audit/verify {forged?}          → check it with no keys
 *   GET  /api/plans/:id/audit/files/:name               → download one file
 *   GET  /api/payees/:name/payslips
 *   POST /api/payees/:name/prove {signature}            → ringproof1: link + verifier URL
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { DeskError, type Desk } from "./desk.ts";

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
};

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 256_000) throw new DeskError("request body too large", 413);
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

type Handler = (m: string[], body: () => Promise<Record<string, unknown>>) => unknown;

export function deskServer(desk: Desk): Server {
  const routes: [method: string, path: RegExp, handler: Handler][] = [
    ["GET", /^\/api\/info$/, () => desk.info()],
    ["GET", /^\/api\/treasury$/, () => desk.treasury()],
    ["POST", /^\/api\/treasury\/split$/, async (_m, b) => desk.split(Number((await b())["parts"]))],
    [
      "POST",
      /^\/api\/treasury\/deposit$/,
      async (_m, b) => {
        const v = String((await b())["lamports"] ?? "");
        if (!/^\d{1,12}$/.test(v)) throw new DeskError("lamports must be a whole number");
        return desk.deposit(BigInt(v));
      },
    ],
    ["GET", /^\/api\/plans$/, () => desk.plans()],
    [
      "POST",
      /^\/api\/plans$/,
      async (_m, b) => {
        const body = await b();
        if (typeof body["csv"] !== "string") throw new DeskError("csv must be a string");
        const max = body["maxPerBatch"] === undefined ? 15 : Number(body["maxPerBatch"]);
        if (!Number.isInteger(max) || max < 1 || max > 15) throw new DeskError("maxPerBatch must be 1 to 15");
        return desk.plan(body["csv"], max);
      },
    ],
    ["GET", /^\/api\/plans\/([^/]+)$/, (m) => desk.planStatus(m[1]!)],
    [
      "POST",
      /^\/api\/plans\/([^/]+)\/run$/,
      async (m, b) => {
        const body = await b();
        return desk.run(m[1]!, {
          ...(body["concurrency"] === undefined ? {} : { concurrency: Number(body["concurrency"]) }),
          ...(typeof body["crashAfter"] === "string" ? { crashAfter: body["crashAfter"] } : {}),
        });
      },
    ],
    ["POST", /^\/api\/plans\/([^/]+)\/audit$/, (m) => desk.audit(m[1]!)],
    ["POST", /^\/api\/plans\/([^/]+)\/audit\/verify$/, async (m, b) => desk.verifyAudit(m[1]!, { forged: (await b())["forged"] === true })],
    ["GET", /^\/api\/payees\/([^/]+)\/payslips$/, (m) => desk.payslips(decodeURIComponent(m[1]!))],
    ["POST", /^\/api\/payees\/([^/]+)\/prove$/, async (m, b) => desk.prove(decodeURIComponent(m[1]!), String((await b())["signature"] ?? ""))],
  ];

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://desk");
    // Downloads are plain files, not JSON.
    const file = /^\/api\/plans\/([^/]+)\/audit\/files\/([^/]+)$/.exec(url.pathname);
    try {
      // The desk acts with the treasury key: answer only requests addressed to this machine, and
      // state changes only from local pages (DNS rebinding, cross-site forms).
      if (!isLocal(req.headers.host)) throw new DeskError("the desk only answers on localhost", 403);
      if (req.method !== "GET" && req.headers.origin !== undefined && !isLocal(req.headers.origin)) {
        throw new DeskError("cross-origin requests are refused", 403);
      }
      if (file && req.method === "GET") {
        const body = desk.auditFile(file[1]!, file[2]!);
        res.writeHead(200, {
          "content-type": file[2]!.endsWith(".json") ? "application/json" : "text/plain; charset=utf-8",
          "content-disposition": `attachment; filename="${file[2]}"`,
        });
        res.end(body);
        return;
      }
      for (const [method, path, handler] of routes) {
        const m = path.exec(url.pathname);
        if (!m) continue;
        if (req.method !== method) continue;
        if (method === "POST" && !String(req.headers["content-type"] ?? "").startsWith("application/json")) {
          throw new DeskError("send application/json", 415);
        }
        json(res, 200, await handler(m, () => readJson(req)));
        return;
      }
      json(res, 404, { error: "not found" });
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
