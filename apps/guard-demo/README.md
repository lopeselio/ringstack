# Derivation guard demo

A page for trying the [derivation guard extension](../derivation-guard-extension): it shows what a website gets from the wallet signature that unlocks your Helius Privacy activity, with the guard and without it.

Live: https://lopeselio.github.io/ringstack/guard/

The page brings its own test wallet: a fresh key made in the page, with no funds, gone on reload. It announces itself over Wallet Standard the way a wallet extension does, and signs whatever it is asked. Three buttons ask it for a signature:

- **Verify wallet to claim**: a phishing page asking for the key-derivation signature. Without the guard, the wallet signs and the page derives the wallet's viewing key from the signature, with the Helius Privacy SDK, right there. With the guard, a browser dialog names the site first; press Cancel and the page gets a "user rejected" error (code 4001).
- **Set up private account**: the same request from an app you trust. With the guard, press OK and it goes through.
- **Sign in with Solana**: an ordinary message. The guard lets it through without asking.

The banner at the top says whether the guard is on: with the extension installed, the wallet the page finds is the guard's wrapper, not the object the test wallet registered.

Everything runs in the page. Nothing is sent anywhere, and your own wallet is never asked.

## Run it

```bash
pnpm --filter @ringstack/guard-demo dev      # http://localhost:5182
pnpm --filter @ringstack/guard-demo build    # static dist/, relative paths
```

The test wallet needs Ed25519 in Web Crypto: Chrome, Edge or Brave 113 or later, or a recent Firefox or Safari.
