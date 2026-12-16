/**
 * Start the escrow desk API.
 *
 *   pnpm --filter @ringstack/milestone-escrow-client desk        (after desk:setup)
 *
 *   DESK_DIR           directory desk:setup wrote (default zk/milestone-escrow/client/.desk)
 *   PORT, HOST         listen address (default 4300, 127.0.0.1)
 *   ESCROW_PROGRAM_ID  the deployed program (default its declare_id)
 *   ZOLANA_NETWORK     devnet
 */
import { resolve } from "node:path";

import { networkFromEnv } from "@ringstack/core";
import { address } from "@solana/kit";

import { ESCROW_PROGRAM_ID } from "../escrow.ts";
import { EscrowDesk } from "./desk.ts";
import { deskServer } from "./server.ts";

const dir = resolve(process.env["DESK_DIR"] ?? resolve(import.meta.dirname, "../../.desk"));
const host = process.env["HOST"] ?? "127.0.0.1";
const port = Number(process.env["PORT"] ?? 4300);
const network = networkFromEnv();
const programId = process.env["ESCROW_PROGRAM_ID"] ? address(process.env["ESCROW_PROGRAM_ID"]) : ESCROW_PROGRAM_ID;

const desk = await EscrowDesk.open({ dir, network, programId });
deskServer(desk).listen(port, host, () => {
  console.log(JSON.stringify({ msg: "escrow desk", url: `http://${host}:${port}`, network, programId, dir }));
});
