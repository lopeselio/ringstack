import "@fontsource/instrument-sans/400.css";
import "@fontsource/instrument-sans/500.css";
import "@fontsource/instrument-sans/600.css";
import "@fontsource/martian-mono/400.css";
import "@fontsource/martian-mono/500.css";
import "./style.css";

import type { SolanaSignMessageFeature } from "@solana/wallet-standard-features";
import { getWallets } from "@wallet-standard/app";
import type { Wallet } from "@wallet-standard/base";

import { WALLET_NAME, createTestWallet, type TestWallet } from "./wallet.ts";

const EXTENSION = "https://github.com/lopeselio/ringstack/tree/main/apps/derivation-guard-extension";
const app = document.getElementById("app")!;

type Child = Node | string | undefined | false | null;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const c of children) if (c !== undefined && c !== false && c !== null) el.append(c);
  return el;
}
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const short = (s: string, n = 6) => (s.length <= 2 * n + 1 ? s : `${s.slice(0, n)}…${s.slice(-n)}`);

/** What a site does with the derivation signature: the wallet's private keys, as the SDK derives them. */
async function whatItUnlocks(tw: TestWallet, signature: Uint8Array) {
  const { initializePoseidon, LocalShieldedKeys } = await import("@heliuslabs/spr");
  await initializePoseidon();
  const keys = LocalShieldedKeys.fromDerivationSeed({ solanaPublicKey: tw.address as never, derivationSeed: signature });
  return { viewingKey: hex(keys.viewingPublicKeys()[0]!.toBytes()) };
}

type Kind = "setup" | "phish" | "signin";

async function start() {
  if (!(await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign"]).then(() => true, () => false))) {
    app.replaceChildren(h("p", { class: "empty" }, "This browser can't make Ed25519 keys, which the test wallet needs. Try a recent Chrome, Edge or Brave."));
    return;
  }
  const tw = await createTestWallet();
  // The page as a dApp: it finds wallets the standard way. With the guard installed, what it gets back is a
  // wrapped wallet, not the object the test wallet registered.
  const found = getWallets().get().find((w) => w.name === WALLET_NAME) as Wallet;
  const guarded = found !== tw.wallet;
  const { ed25519DerivationMessage } = await import("@heliuslabs/spr/keypair");

  async function request(kind: Kind, out: HTMLElement, button: HTMLButtonElement) {
    const message =
      kind === "signin"
        ? new TextEncoder().encode(`${location.host} wants you to sign in with your Solana account:\n${tw.address}\n\nIssued At: ${new Date().toISOString()}`)
        : ed25519DerivationMessage(tw.publicKey as never);
    const feature = found.features["solana:signMessage"] as SolanaSignMessageFeature["solana:signMessage"];
    button.disabled = true;
    out.replaceChildren(h("p", { class: "muted" }, "Asking the wallet…"));
    try {
      const [res] = await feature.signMessage({ account: found.accounts[0]!, message });
      const signature = res!.signature;
      if (kind === "signin") {
        out.replaceChildren(h("div", { class: "result neutral" }, h("strong", {}, "Signed. "), "An ordinary message goes to the wallet as usual.",
          h("span", { class: "detail mono" }, `signature ${short(hex(signature), 10)}`)));
        return;
      }
      const unlocked = await whatItUnlocks(tw, signature);
      out.replaceChildren(h("div", { class: `result ${kind === "phish" ? "bad" : "neutral"}` },
        h("strong", {}, kind === "phish" ? "The site got the signature. " : "Signed. "),
        kind === "phish"
          ? "From it, the site derived this wallet's private keys. It can now read the private balance and every private payment this wallet sends or receives."
          : "This is the one signature a Helius Privacy app needs to set up your private account. Here, you meant to give it.",
        h("dl", { class: "kv" }, h("dt", {}, "Viewing key"), h("dd", {}, short(unlocked.viewingKey, 12))),
      ));
    } catch (e) {
      const err = e as { code?: number; message?: string };
      out.replaceChildren(err.code === 4001
        ? h("div", { class: "result ok" }, h("strong", {}, "Refused. "), "The guard stopped the request before it reached the wallet. Nothing was signed, and the site got a \"user rejected\" error (code 4001).")
        : h("div", { class: "result bad" }, `Failed: ${err.message ?? String(e)}`));
    } finally {
      button.disabled = false;
    }
  }

  const card = (kind: Kind, title: string, body: string, label: string, tone: string) => {
    const out = h("div", { class: "out", "aria-live": "polite" });
    const b = h("button", { type: "button", class: tone }, label);
    b.addEventListener("click", () => void request(kind, out, b));
    return h("article", { class: `case ${kind}` }, h("h3", {}, title), h("p", {}, body), b, out);
  };

  app.replaceChildren(
    h("header", { class: "head" },
      h("h1", {}, "One signature unlocks a private account"),
      h("p", { class: "lede" }, "A Helius Privacy app sets up your private account by asking your wallet to sign one fixed message. Whoever has that signature can read your private balance and every private payment. A phishing site can ask for the same signature, and most wallets show it as an ordinary \"sign message\" prompt."),
    ),
    h("section", { class: `status ${guarded ? "on" : "off"}` },
      h("div", {},
        h("h2", {}, guarded ? "Derivation guard is on" : "No derivation guard"),
        h("p", {}, guarded
          ? "This browser has the guard extension. A request for the derivation signature opens a browser dialog naming the site first; anything else goes to the wallet as usual."
          : "Requests go straight to the wallet. ", !guarded && h("a", { href: EXTENSION, target: "_blank", rel: "noopener" }, "Install the extension"), !guarded && ", reload, and try again."),
      ),
      h("div", { class: "wallet" },
        h("p", { class: "label" }, WALLET_NAME),
        h("p", { class: "mono" }, short(tw.address, 8)),
        h("p", { class: "note" }, "Made up for this page: no funds, gone on reload. It signs whatever it is asked, like a careless click on Approve."),
      ),
    ),
    h("section", { class: "cases" },
      card("phish", "A site says \"verify your wallet\"", "A phishing page dressed up as an airdrop claim. Behind the button, it asks for the derivation signature.", "Verify wallet to claim", "danger"),
      card("setup", "You set up a private account", "What a Helius Privacy app you trust asks once, when you first use it. It's the same request.", "Set up private account", ""),
      card("signin", "You sign in to a site", "An ordinary sign-in message. The guard doesn't touch it.", "Sign in with Solana", "secondary"),
    ),
    h("footer", {},
      h("p", {}, "Everything here runs in this page: the test wallet, the request, and the key derivation (with the Helius Privacy SDK). Nothing is sent anywhere. ",
        h("a", { href: EXTENSION, target: "_blank", rel: "noopener" }, "The guard"), " is open source, needs no permissions, and also ships as a library wallets can call."),
    ),
  );
}

void start().catch((e) => app.replaceChildren(h("p", { class: "empty" }, `Couldn't start: ${(e as Error).message}`)));
