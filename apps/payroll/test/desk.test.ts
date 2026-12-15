import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { parseCsvRecords } from "../src/csv.ts";
import { writeAuditBundle, type Audit } from "../src/audit.ts";
import { DeskError, forgeFirstAmount, type Desk } from "../src/desk/desk.ts";
import { deskServer, isLocal } from "../src/desk/server.ts";

const audit: Audit = {
  manifest: {
    version: 1, planId: "abc", cluster: "localnet", treasury: "T", mint: "So11111111111111111111111111111111111111112",
    decimals: 9, payees: 2, total: "3000", batches: 1, createdAt: new Date(0).toISOString(),
  },
  batches: [{ id: "b001", signature: "sig", slot: "5", receipt: "ringrcpt1:x" }],
  payments: [
    { line: 2, batch: "b001", recipient: "R1", amountUi: "0.000001", amount: "1000", memo: 'Nov, "bonus"', signature: "sig", outputSlot: 1, commitment: "verified" },
    { line: 3, batch: "b001", recipient: "R2", amountUi: "0.000002", amount: "2000", memo: "", signature: "sig", outputSlot: 2, commitment: "verified" },
  ],
};

describe("forgeFirstAmount", () => {
  it("changes only the first amount, keeps memos intact, and re-hashes the file", () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-"));
    writeAuditBundle(dir, audit);
    expect(forgeFirstAmount(dir)).toMatch(/from 1000 to 10000/);
    const text = readFileSync(join(dir, "payments.csv"), "utf8");
    const rows = parseCsvRecords(text);
    const col = rows[0]!.fields.indexOf("amount");
    expect(rows[1]!.fields[col]).toBe("10000");
    expect(rows[1]!.fields[5]).toBe('Nov, "bonus"');
    expect(rows[2]!.fields[col]).toBe("2000");
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    expect(manifest.files["payments.csv"]).toBe(createHash("sha256").update(text).digest("hex"));
  });
});

describe("desk API", () => {
  const calls: unknown[] = [];
  const fake = {
    info: () => ({ network: "localnet" }),
    planStatus: (id: string) => {
      throw new DeskError(`unknown plan ${id}`, 404);
    },
    plan: (csv: string, max: number) => (calls.push([csv, max]), { plan: { planId: "p" } }),
    auditFile: (_id: string, name: string) => `file ${name}`,
  } as unknown as Desk;
  const server = deskServer(fake);
  let base = "";
  beforeAll(async () => {
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());

  it("routes GETs and maps DeskError to its status", async () => {
    expect(await (await fetch(`${base}/api/info`)).json()).toEqual({ network: "localnet" });
    const r = await fetch(`${base}/api/plans/nope`);
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: "unknown plan nope" });
    expect((await fetch(`${base}/api/elsewhere`)).status).toBe(404);
  });

  it("requires JSON bodies and validates plan input", async () => {
    expect((await fetch(`${base}/api/plans`, { method: "POST", body: "csv" })).status).toBe(415);
    const post = (body: unknown) =>
      fetch(`${base}/api/plans`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect((await post({ csv: 5 })).status).toBe(400);
    expect((await post({ csv: "a", maxPerBatch: 40 })).status).toBe(400);
    expect((await post({ csv: "address,amount\n", maxPerBatch: 3 })).status).toBe(200);
    expect(calls).toEqual([["address,amount\n", 3]]);
  });

  it("refuses non-local Host and Origin headers", async () => {
    const http = await import("node:http");
    const status = (headers: Record<string, string>, method = "GET") =>
      new Promise<number>((ok) => {
        const r = http.request(`${base}/api/info`, { method, headers }, (res) => ok(res.statusCode ?? 0));
        r.end();
      });
    expect(await status({ host: "evil.example:4100" })).toBe(403);
    expect(await status({ host: "localhost:5180" })).toBe(200);
    expect(await status({ host: "127.0.0.1", origin: "https://evil.example", "content-type": "application/json" }, "POST")).toBe(403);
  });

  it("serves audit files as downloads", async () => {
    const r = await fetch(`${base}/api/plans/abc/audit/files/payments.csv`);
    expect(r.headers.get("content-disposition")).toBe('attachment; filename="payments.csv"');
    expect(await r.text()).toBe("file payments.csv");
  });
});

describe("isLocal", () => {
  it("accepts loopback hosts and origins only", () => {
    for (const ok of ["localhost:4100", "127.0.0.1", "[::1]:5180", "http://localhost:5180"]) expect(isLocal(ok)).toBe(true);
    for (const bad of [undefined, "", "evil.example", "localhost.evil.example:4100", "http://127.0.0.1.nip.io"]) expect(isLocal(bad)).toBe(false);
  });
});
