# AGENTS.md — openfox-relay

## Overview

OpenFox v2 plugin (`apiVersion: 2`) + self-hosted blind relay + mobile web app.
Forwards questions, security confirmations, workflow steps and (optionally) the full
conversation; all payloads are end-to-end encrypted (X25519 + HKDF + AES-256-GCM) so the
relay only stores ciphertext.

## Where to change what

- **Crypto / AAD format / key handling** → `src/crypto.ts` (shared by plugin and PWA).
- **Wire shape of a queued item or a payload** → `src/protocol.ts` (`RelayEnvelope`,
  `OutboundPayload`, `InboundPayload`) — do not re-declare it elsewhere.
- **What OpenFox forwards** (hooks, filtering, chunking, modes) → `src/plugin/bridge.ts`
  (`handleHook`, `push*`), toggles in `src/plugin/settings.ts`.
- **Relay HTTP routes, auth, throttling** → `src/relay/server.ts`; storage caps and
  persistence in `src/relay/store.ts`; CLI flags in `src/relay/main.ts`.
- **Web Push (VAPID, wake-up notifications)** → `src/relay/push.ts` + `/v1/vapid` and
  `/v1/:installId/push` in `src/relay/server.ts`; service worker `src/pwa/sw.js`;
  subscription flow in `src/client/app.ts` (`subscribeToPush`, `ensurePushSubscription`).
- **Phone UI** → `src/client/app.ts` (logic, strings) + `src/pwa/` (shell, CSS, manifest,
  service worker, PNG icons + JetBrains Mono font copied from the OpenFox web build).
  `scripts/stamp-pwa.mjs` runs after `tsup` on every build: it hashes `app.js`/`styles.css`
  into the asset URLs, writes `<meta name="build">` + `build.json` and stamps the `BUILD`
  constant in `sw.js` so every deploy is a byte change. Never hardcode an asset URL
  without its `?v=` hash.
  OpenFox look: tokens in `src/pwa/styles.css` mirror `openfox/web/src/styles/theme.css`.
  Layout: burger drawer (session list + settings) over a default page listing every
  pending card, each tagged with its project chip (`projectName` from the payload).

## Invariants — do not break

- `messageAad(installId, direction, messageId)` must stay identical on both sides;
  direction is `p2d` (plugin→device) or `d2p` (device→plugin).
- The relay must never receive plaintext, a bearer token in a URL, or a bearer token in a
  log line. Tokens are stored only as SHA-256 hashes (`store.ts`).
- Bounds: 256 KB body, 200 envelopes per box, 7-day envelope TTL, 1000 installations,
  throttled `/v1/pair` and `/v1/installations/register`.
- One device per installation: pairing replaces the device token.
- The relay is plain `node:http` and binds to `127.0.0.1` by default — TLS is provided by
  a reverse proxy. The PWA **requires** a secure context for WebCrypto and shows a
  "HTTPS required" notice otherwise.
- Push payloads must stay **content-free** (they travel through FCM/APNs): only the
  wake-up hint, never OpenFox text. The real payload is fetched + decrypted by the app.
- Without a push subscription the phone only polls while the page is open; the plugin
  panel reports the device as stale (`lastDeviceSeenAt`) after 2 minutes and flags
  `pushEnabled` from the relay state.

## Commands

`npm run typecheck` · `npm run build` (plugin + relay + PWA into `dist/`) · `npm test`

Container: `Dockerfile` (multi-stage, relay + PWA, healthcheck on `/v1/vapid`),
`docker-compose.yml`, and `.github/workflows/docker.yml` publishing multi-arch
(amd64 + arm64) images to `ghcr.io/jamesdadams/openfox-relay` (`:latest` on main,
semver on `v*` tags). CI workflow runs typecheck + test + build on every push/PR.
