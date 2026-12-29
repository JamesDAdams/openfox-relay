# openfox-relay

End-to-end encrypted bridge for OpenFox. A self-hosted **blind relay** forwards OpenFox
questions, security confirmations, workflow user steps (and, optionally, the full
conversation) to a **mobile web app**. Everything is encrypted on the sender side and
decrypted in the browser: the relay only ever stores ciphertext.

```
OpenFox plugin  ──X25519/AES-256-GCM──▶  relay (ciphertext only)  ──▶  phone (decrypts in browser)
        ▲                                                                       │
        └─────────────────── encrypted answer ◀── relay ◀───────────────────────┘
```

## Requirements: the phone app needs HTTPS

The phone app encrypts and decrypts with the browser's **WebCrypto** API
(`crypto.subtle`), which browsers only expose in a secure context. Serving the relay on
plain `http://<lan-ip>` will show a "HTTPS required" notice instead of the app.

Put the relay behind a TLS terminator (any of these works; it only needs to forward to
`127.0.0.1:8787`):

- `caddy reverse-proxy --from openfox.jamestech.fr --to 127.0.0.1:8787`
- nginx with a certificate (see `openfox/docs/REVERSE-PROXY.md`)
- an internal CA / corporate reverse proxy

`http://localhost:8787` also works for testing on the same machine.

## Build & run

```bash
npm install
npm run typecheck
npm test
npm run build

# Relay + PWA. Defaults to loopback; expose it only through your HTTPS proxy.
node dist/relay/server.js --port 8787 --host 127.0.0.1 --data ./relay-data.json
```

Relay flags: `--port` (env `OPENFOX_RELAY_PORT`), `--host` (`OPENFOX_RELAY_HOST`),
`--data` (`OPENFOX_RELAY_DATA`), `--public` (directory served as the PWA),
`--vapid-subject` (`OPENFOX_RELAY_VAPID_SUBJECT`, default `mailto:openfox-relay@openfox.jamestech.fr`).

## Docker

The image contains the relay **and** the PWA (one container, port 8787). CI publishes
it to GHCR on every push to `main` (`:latest`) and on `v*` tags (semver tags).

```bash
docker run -d --name openfox-relay \
  -p 127.0.0.1:8787:8787 \
  -v openfox-relay-data:/data \
  ghcr.io/jamesdadams/openfox-relay:latest
```

`docker-compose.yml` does the same; then expose port 8787 through your HTTPS reverse
proxy (Caddy/nginx) — the phone needs HTTPS for WebCrypto. Data (installations,
VAPID keys) lives in the `/data` volume. The image is multi-arch (amd64 + arm64), packs
the relay and the PWA together, and declares a healthcheck on `/v1/vapid`.

Set `OPENFOX_RELAY_VAPID_SUBJECT` to a `mailto:` or `https:` you control so push
services can reach you if they need to (e.g. `mailto:you@example.com`).

## Pairing a phone

1. In OpenFox: Settings → Plugins → **Encrypted Relay**, enable the bridge and Save. The
   **Relay URL** already defaults to `https://openfox.jamestech.fr`; change it only for
   your own relay.
2. Open the **Encrypted Relay** panel and click **New pairing code**. The panel shows the
   installation id, an 8-character single-use code (5-minute TTL) and a **pairing link**.
3. Open the pairing link on the phone (or the relay URL, then type the id and code).
4. The phone creates its own key pair; its private key stays in the phone's `localStorage`.

## Layout

| Path              | Role                                                                                |
| ----------------- | ----------------------------------------------------------------------------------- |
| `src/crypto.ts`   | Shared WebCrypto primitives (X25519 + HKDF-SHA256 + AES-256-GCM) used by both sides |
| `src/protocol.ts` | Payload shapes + `RelayEnvelope` exchanged through the relay                        |
| `src/plugin/`     | The OpenFox v2 plugin (hooks, settings, UI panel, RPCs, polling bridge)             |
| `src/relay/`      | The relay server (`node:http` only) + store                                         |
| `src/client/`     | The phone web app (ES module bundled to `dist/pwa/app.js`)                          |
| `src/pwa/`        | Static shell: HTML, CSS, manifest, icon                                             |

## Security model

- Each side owns an **X25519** key pair. The plugin's private key lives in OpenFox plugin
  storage; the phone's private key lives in its own `localStorage`.
- Every message is sealed with an ephemeral X25519 key + HKDF-SHA256 + **AES-256-GCM**.
  The AAD binds `installId | direction | messageId`, so a ciphertext cannot be replayed
  across installations or mixed up between directions.
- Two separate bearer tokens: the **plugin token** (this machine) and a **device token**
  created at pairing. They are never placed in a URL and are never logged; the relay
  stores only their SHA-256 hashes.
- Pairing uses a **single-use 8-character code** with a 5-minute TTL.
- The relay keeps opaque envelopes only: default TTL 7 days, 200 envelopes per box,
  256 KB per body, at most 1000 installations. It never decrypts, inspects or logs
  payload contents. Pairing and registration are throttled per IP.

## Notifications (Web Push)

The phone app can register a **Web Push** subscription so OpenFox interruptions reach you
while the phone is locked:

- The relay owns a **VAPID** key pair (generated on first start, persisted in the store)
  and exposes the public half at `GET /v1/vapid`.
- In the phone app, open the **burger menu** (top-left) and tap **Enable notifications**.
  It registers `src/pwa/sw.js`, asks the browser for permission, subscribes, and POSTs the
  subscription to `POST /v1/:installId/push` (device token required). `DELETE` the same
  route to forget it. The menu also has **Send test notification**, which pushes on
  demand and shows the real failure reason (e.g. Apple `403 BadJwtToken`).
- The relay sends a **content-free wake-up push** (`{type:'openfox-relay', installId}`)
  only when the plugin queues a prompt that needs an answer — question, permission
  request or workflow step. Chat messages, resolved notices and session announcements
  stay silent (even in Full conversation mode). Nothing sensitive goes through
  FCM/APNs: the notification says "Nouvelle demande en attente", and the app decrypts
  the real payload from the relay when it opens.
- The relay drops a subscription automatically when the push service answers 404/410;
  `sw.js` re-registers the subscription on `pushsubscriptionchange` (Safari rotates it),
  and the app refreshes it on every launch.
- **VAPID subject**: Apple's push service rejects a localhost-based subject with
  `403 BadJwtToken`, so the default is a real address. Override it with
  `OPENFOX_RELAY_VAPID_SUBJECT` if you prefer your own.

**Platform constraints**: Web Push works on **Android Chrome** and on **iOS 16.4+ only
when the app is added to the home screen** (not in a Safari tab — the app tells you this).
The icon uses the PNG (`icon-192.png`) because iOS will not render an SVG notification
icon. Without push — or while no push subscription is registered — the phone falls back to
polling the relay every 3 seconds while the page is open, and the plugin panel warns when
the device has not polled for 2+ minutes.

## Phone UI

- **Burger menu** (top-left): the conversation list (all conversations + one entry per
  OpenFox session, with its project chip and pending count), then the build number.
  Settings sits **pinned at the bottom** of the drawer — enable notifications, send a test notification, erase this
  phone, installation id and relay status.
- **Default page** ("All conversations"): every pending request from all conversations,
  newest first — questions, permission requests and workflow steps only. Each card shows
  its kind, the **project** it comes from and the session title. **Swipe a card left** to
  remove it from the page; the removal is remembered in `localStorage`
  (`openfox-relay-dismissed`).
- **Conversation view** (pick a session in the drawer): the same cards for that
  conversation, plus the assistant text messages when the plugin forwards them (Full
  conversation mode).
- Conversation mode is configured on the OpenFox side (plugin setting "Forwarding mode"),
  and only affects what is stored/visible in a conversation — never what triggers a
  notification (always question/permission/workflow).

## Caching & updates

The shell (`index.html`), `sw.js` **and `build.json`** are served `no-store` with
`cdn-cache-control: no-store` so a CDN in front of the relay (Cloudflare…) cannot pin an
old version — a cached `build.json` would make the app reload in a loop. Asset
URLs carry a content hash (`app.js?v=<hash>`, `styles.css?v=<hash>`) and the build id
lives in `<meta name="build">` + `build.json`. The app checks `build.json` every 30 s and
reloads itself when a newer build is deployed (once per target build, never while a poll
is in flight); the build id is shown at the bottom of the burger menu.

The list of already-rendered envelope ids (`localStorage: openfox-relay-shown`) survives
reloads, and the poll only advances its cursor after the relay acknowledged the deletion —
a reload or a lost ack can never show the same question twice. On the plugin side,
`RelayBridge.pushedRefs` dedupes repeated `user.question` / `user.confirmation` /
`workflow.execution.changed` hooks for the same interaction.

## Limitations

- **Polling fallback.** Without a push subscription the phone polls while the page is
  open. Notifications do not fire retroactively if you had none at the time.
- One device per installation at a time: pairing a new phone replaces the previous device
  token (the old phone gets a "this device was unpaired" notice).
- Long AI messages are split into 3 KB chunks by the plugin on top of the 256 KB
  envelope cap.
