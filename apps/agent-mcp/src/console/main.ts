/**
 * Start the agent console API: the MCP server's tools over HTTP for the console UI.
 *
 *   AGENT_KEYPAIR=.devnet/agent.json ZOLANA_NETWORK=devnet pnpm --filter @ringstack/agent-mcp console
 *
 *   Same environment as the MCP server (config.ts), plus:
 *   PAID_API_URL   the paid API the console suggests (default the hosted paywall demo)
 *   PORT, HOST     listen address (default 4200, 127.0.0.1)
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { createSprClient, initializePoseidon } from "@heliuslabs/spr";
import { RingSession, clientConfigFromEnv, loadShieldedKeypair, networkFromEnv } from "@ringstack/core";
import { SpendLedger } from "@ringstack/paywall";

import { loadAgentConfig } from "../config.ts";
import { AgentConsole } from "./console.ts";
import { consoleServer } from "./server.ts";

const config = loadAgentConfig();
mkdirSync(dirname(config.ledgerPath), { recursive: true, mode: 0o700 });
const host = process.env["HOST"] ?? "127.0.0.1";
const port = Number(process.env["PORT"] ?? 4200);
const apiUrl = process.env["PAID_API_URL"] ?? "https://ringstack-paywall-demo.azurewebsites.net";

await initializePoseidon();
const client = await createSprClient(clientConfigFromEnv());
const session = await RingSession.open(client, await loadShieldedKeypair(config.keypair));
const agent = await AgentConsole.open({
  session,
  cluster: networkFromEnv(),
  policy: config.policy,
  ledger: new SpendLedger(config.ledgerPath),
});
consoleServer(agent, { apiUrl }).listen(port, host, () => {
  console.log(JSON.stringify({ msg: "agent console", url: `http://${host}:${port}`, agent: session.owner, apiUrl }));
});
