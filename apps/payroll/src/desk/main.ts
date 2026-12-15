/**
 * Start the payroll desk API.
 *
 *   pnpm --filter @ringstack/payroll desk            (after desk:setup, or with your own DESK_DIR)
 *
 *   DESK_DIR       directory with treasury.json (default apps/payroll/.demo)
 *   PORT, HOST     listen address (default 4100, 127.0.0.1)
 *   VERIFIER_URL   where payee proofs open (default the hosted verifier)
 *   ZOLANA_NETWORK localnet | devnet
 */
import { resolve } from "node:path";

import { networkFromEnv } from "@ringstack/core";

import { Desk } from "./desk.ts";
import { deskServer } from "./server.ts";

const dir = resolve(process.env["DESK_DIR"] ?? resolve(import.meta.dirname, "../../.demo"));
const host = process.env["HOST"] ?? "127.0.0.1";
const port = Number(process.env["PORT"] ?? 4100);
const network = networkFromEnv();

const desk = await Desk.open({
  dir,
  network,
  verifierUrl: process.env["VERIFIER_URL"] ?? "https://lopeselio.github.io/ringstack/verify/",
});
deskServer(desk).listen(port, host, () => {
  console.log(JSON.stringify({ msg: "payroll desk", url: `http://${host}:${port}`, network, dir }));
});
