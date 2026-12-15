/**
 * The agent console: the MCP server's tools, called the way an AI calls them,
 * with every HTTP exchange of a paid call recorded so a person can see it.
 *
 * It connects an MCP client to `createAgentServer` in memory, so each question
 * goes through the real `paid_fetch` tool, and the tool result shown is exactly
 * what a model would receive.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { RingSession } from "@ringstack/core";
import type { Cluster } from "@ringstack/core/receipt";
import { PAYMENT_HEADER, REQUEST_HEADER, SETTLED_HEADER, type SpendLedger, type SpendPolicy } from "@ringstack/paywall";

import { createAgentServer } from "../server.ts";

/** One HTTP request the agent made, and what came back. */
export interface Exchange {
  readonly method: string;
  readonly url: string;
  /** RingPay-Payment, when the request carried one. */
  readonly payment?: string;
  readonly status: number;
  readonly statusText: string;
  /** RingPay-Request / RingPay-Settled, when the response carried them. */
  readonly request?: string;
  readonly settled?: string;
  readonly contentType?: string;
  readonly body: string;
  readonly ms: number;
}

export interface ToolCall {
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
  /** The tool result's text, exactly as the model receives it. */
  readonly text: string;
  readonly isError: boolean;
}

export interface AskResult {
  readonly call: ToolCall;
  readonly exchanges: readonly Exchange[];
  readonly ms: number;
}

const MAX_BODY = 20_000;

/**
 * How long one tool call may take. A paid call can sync the wallet, wait out a cold API, build and send a
 * private payment, then retry while the API indexes it: well past the SDK's 60 s default.
 */
export const TOOL_TIMEOUT_MS = 5 * 60_000;

export interface ConsoleOptions {
  readonly session: RingSession;
  readonly cluster: Cluster;
  readonly policy: SpendPolicy;
  readonly ledger: SpendLedger;
  readonly fetch?: typeof fetch;
}

export class AgentConsole {
  readonly session: RingSession;
  readonly cluster: Cluster;
  #policy: SpendPolicy;
  readonly #client: Client;
  #recording: Exchange[] | undefined;
  #queue: Promise<unknown> = Promise.resolve();

  private constructor(opts: ConsoleOptions, client: Client) {
    this.session = opts.session;
    this.cluster = opts.cluster;
    this.#policy = opts.policy;
    this.#client = client;
  }

  static async open(opts: ConsoleOptions): Promise<AgentConsole> {
    const inner = opts.fetch ?? fetch;
    let self: AgentConsole | undefined;
    const recordingFetch: typeof fetch = async (input, init) => {
      const t = Date.now();
      const req = new Request(input, init);
      const res = await inner(input, init);
      const body = await res.clone().text();
      const log = self === undefined ? undefined : self.#recording;
      log?.push({
        method: req.method,
        url: req.url,
        ...optional("payment", req.headers.get(PAYMENT_HEADER)),
        status: res.status,
        statusText: res.statusText,
        ...optional("request", res.headers.get(REQUEST_HEADER)),
        ...optional("settled", res.headers.get(SETTLED_HEADER)),
        ...optional("contentType", res.headers.get("content-type")),
        body: body.length > MAX_BODY ? `${body.slice(0, MAX_BODY)}… (truncated)` : body,
        ms: Date.now() - t,
      });
      return res;
    };
    const server = createAgentServer({
      session: opts.session,
      cluster: opts.cluster,
      policy: () => self!.#policy,
      ledger: opts.ledger,
      fetch: recordingFetch,
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "ringstack-agent-console", version: "0.0.0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    self = new AgentConsole(opts, client);
    return self;
  }

  get policy(): SpendPolicy {
    return this.#policy;
  }

  setPolicy(policy: SpendPolicy): void {
    this.#policy = policy;
  }

  /** Call one MCP tool; returns its result text exactly as a model gets it. */
  async tool(name: string, args: Record<string, unknown> = {}): Promise<ToolCall> {
    const res = await this.#client.callTool({ name, arguments: args }, CallToolResultSchema, { timeout: TOOL_TIMEOUT_MS });
    const content = (res.content ?? []) as { type: string; text?: string }[];
    return {
      tool: name,
      arguments: args,
      text: content.map((c) => (c.type === "text" ? c.text ?? "" : `[${c.type}]`)).join("\n"),
      isError: res.isError === true,
    };
  }

  /** `paid_fetch` one URL, recording the HTTP exchanges it makes. One at a time. */
  ask(url: string, method = "GET"): Promise<AskResult> {
    const run = this.#queue.then(async () => {
      const t = Date.now();
      this.#recording = [];
      try {
        const call = await this.tool("paid_fetch", { url, method });
        return { call, exchanges: this.#recording, ms: Date.now() - t };
      } finally {
        this.#recording = undefined;
      }
    });
    this.#queue = run.catch(() => {});
    return run;
  }

  close(): Promise<void> {
    return this.#client.close();
  }
}

function optional<K extends string>(key: K, value: string | null): { [P in K]?: string } {
  return (value === null ? {} : { [key]: value }) as { [P in K]?: string };
}
