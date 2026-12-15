import { describe, expect, it } from "vitest";

import { redactApiKey } from "./redact.ts";
import { VerifyError, endpointsFor, verifyReceipt } from "./verify.ts";

describe("endpointsFor", () => {
  it("uses the localnet ports", () => {
    expect(endpointsFor("localnet", new URLSearchParams())).toEqual({
      rpcUrl: "http://127.0.0.1:8899",
      indexerUrl: "http://127.0.0.1:8784",
    });
  });

  it("reads devnet through the Helius gateway with the build's key", () => {
    expect(endpointsFor("devnet", new URLSearchParams(), "k3y")).toEqual({
      rpcUrl: "https://devnet.helius-rpc.com/?api-key=k3y",
    });
  });

  it("refuses devnet without a key or overrides", () => {
    expect(() => endpointsFor("devnet", new URLSearchParams(), undefined)).toThrow(/no Helius API key/);
  });

  it("applies ?rpc= and ?indexer= overrides", () => {
    const params = new URLSearchParams({ rpc: "https://rpc.example", indexer: "https://idx.example" });
    expect(endpointsFor("devnet", params, "k3y")).toEqual({ rpcUrl: "https://rpc.example", indexerUrl: "https://idx.example" });
    expect(endpointsFor("devnet", new URLSearchParams({ indexer: "https://idx.example" }), undefined)).toEqual({
      rpcUrl: "https://api.devnet.solana.com",
      indexerUrl: "https://idx.example",
    });
  });

  it("asks for ?indexer= when ?rpc= is not a Helius RPC", () => {
    expect(() => endpointsFor("devnet", new URLSearchParams({ rpc: "https://api.devnet.solana.com" }), "k3y")).toThrow(/\?indexer=/);
    expect(endpointsFor("devnet", new URLSearchParams({ rpc: "https://devnet.helius-rpc.com/?api-key=x" }), undefined)).toEqual({
      rpcUrl: "https://devnet.helius-rpc.com/?api-key=x",
    });
  });

  it("rejects mainnet receipts without overrides", () => {
    expect(() => endpointsFor("mainnet", new URLSearchParams(), "k3y")).toThrow(VerifyError);
  });
});

describe("verifyReceipt", () => {
  it("rejects malformed links before any network call", async () => {
    await expect(verifyReceipt("ringrcpt1:nope")).rejects.toThrow(/valid receipt link/);
    await expect(verifyReceipt("hello")).rejects.toThrow(VerifyError);
  });
});

describe("redactApiKey", () => {
  it("masks every api-key value", () => {
    expect(redactApiKey("GET https://devnet.helius-rpc.com/?api-key=abc123&x=1 and (api-key=def)")).toBe(
      "GET https://devnet.helius-rpc.com/?api-key=redacted&x=1 and (api-key=redacted)",
    );
  });
});
