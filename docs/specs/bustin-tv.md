# Spec: Bustin.tv

Written by: Claude Code · Built by: Claude Code · Status: in progress

## Context
Bustin.tv is a live-streaming site inside PolfOS, a play on a 2007-era streaming site, shown in
PolfNet Navigator at `http://www.bustin.tv`. Any member can go live from OBS. Viewers watch with
a chat beside the player, follow channels, subscribe with chips for the season, and send
**Bustin On** donations: chips to the streamer, shown as a spitball that flies out of chat and
splats on the screen.

The relay on the VPS (MediaMTX) already turns a stream into HLS for PolfwackTV. Bustin.tv adds
paths for up to five live channels, an RTMP input for OBS, and has the portal decide who may
publish and watch.

## Decisions
Settled with the owner on 2026-12-15. The builder must not change these.

### Who, how many, where
- **Anyone who can log in to PolfOS** (the watcher role) can make a channel and go live.
- **At most 5 channels live at once** (`bustinMaxLive`, default 5, admin setting, 1–20). A 6th
  stream is refused by the relay, and OBS shows a connection error. The dashboard says why.
- **Bustin.tv is a site inside PolfNet Navigator**, not its own window. Navigator gets a real,
  editable Location bar and a Bookmarks bar with both sites: `polf://casino-for-dummies` (the wiki,
  unchanged) and `http://www.bustin.tv`. A desktop shortcut "Bustin.tv" opens Navigator on Bustin.tv.

### Streaming
- **OBS sends RTMP** to `rtmp://relay.polfwack.com/bustin`. The **stream key** is
  `<channel>?key=<secret>`. The secret is 32 random bytes (base64url), shown once on the dashboard
  and stored only as a SHA-256 hash. **Reset key** makes a new one and ends any stream using the old one.
- **Relay paths:** `bustin/<channel>`, one per channel. `live` (PolfwackTV) is unchanged.
- **The relay switches from JWT auth to HTTP auth.** MediaMTX has one auth method at a time, and
  JWT auth can't cap live channels, revoke keys or log publish attempts. MediaMTX posts every
  publish and read to the portal's **relay-auth listener**, a second small HTTP server in the portal
  container (`RELAY_AUTH_PORT`, default 8097), reached over Tailscale at
  `http://<Unraid Tailscale IP>:8097/relay-auth/<RELAY_AUTH_SECRET>`. The 256-bit secret in the path keeps
  anyone else out. (Docker hides the real source address, so it can't be checked.)
  It answers:
  - **read** of `live` or `bustin/<channel>`: the `token` (or `password`) must be a portal-signed
    ES256 JWT that hasn't expired and grants `read` on that path. 200 with `{"expireAt": <its exp>}`.
    Viewer tokens are made just as now, so `tv.js` doesn't change.
  - **publish** of `live`: a portal-signed JWT granting `publish` on `live` (the 24/7 streamer's
    SRT password, as now). Only over `srt`.
  - **publish** of `bustin/<channel>`: protocol `rtmp`, the `key` query value must hash to that
    channel's key hash, the channel must not be disabled by an admin, and fewer than `bustinMaxLive`
    other channels may be live (counting ones allowed in the last 15 s that the poller hasn't seen yet).
    A second connection with the right key replaces the first (MediaMTX's default), so OBS can
    reconnect after a dropped connection.
  - Anything else: 403. Every answer except reads is logged (see Logging). Reads aren't logged one
    by one, because HLS readers can be checked on every request.
- **Live state** comes from polling MediaMTX's API (`GET /v3/paths/list`) every 5 s over
  Tailscale (`apiAddress: <TAILSCALE_IP>:9997`; MediaMTX sends API calls through the same HTTP
  auth, which allows only `user: portal` with `RELAY_AUTH_SECRET`). A path that turns ready starts
  a broadcast; one that goes away ends it. Reset key and admin "End stream" kick the connection
  with `POST /v3/rtmpconns/kick/<id>`.
- **No transcoding.** Viewers get what OBS sends. The dashboard shows recommended OBS settings:
  H.264 (x264 or NVENC), **B-frames 0** (the relay rejects reordered frames; x264 options `bframes=0`),
  AAC 160 kbps, 2,500–4,500 kbps, keyframe interval 2 s, 720p or 1080p at 30 fps.
- **Viewer count** is people with the channel page open and playing, reported like `/api/watching`
  (a beat every 30 s), not the relay's reader count.

### The site
- **Front page:** "Live now" grid (thumbnail = the channel's offline image or a still placeholder,
  title, category, viewers, streamer name), "Channels you follow", and the "Under construction"
  / visitor-counter flavour of the rest of PolfOS. Branding from the owner's logo.
- **Channel page** (`http://www.bustin.tv/<channel>`): player (left), chat (right), under the
  player the title, category, streamer, live time, viewers, **Follow**, **Subscribe**, **Bustin On**.
  Offline: "<name> is offline", with the channel's about text and last-live time.
- **Dashboard** (`http://www.bustin.tv/dashboard`): create the channel (pick the channel name once:
  3–25 characters, `a-z 0-9 _`), title (≤140), category (from a fixed list: Just Chatting, Casino,
  Games, Music, Art, IRL, Movies & TV, Other), about text (≤500), sub price, emotes, mods, stream key,
  overlay link, OBS settings, and the last 20 broadcasts.
- **Follows and go-live alerts:** following is free. When a followed channel goes live, followers
  with PolfOS open get a desktop balloon "<name> is live on Bustin.tv: <title>", clicking it opens
  the channel. No Discord post in v1.
- **Not in v1:** past broadcasts, clips, raids/hosting.

### Chat
- **One chat per channel**, open whether or not the channel is live. Its own SSE stream, built like
  `Messenger`: 300 characters a message, 20 messages per 20 s per person, slow mode on top.
- **Moderation:** the streamer names **mods** (any member). Streamer, mods and admins can delete a
  message, time someone out (1 min, 10 min, 1 h, 24 h), ban and unban, set **slow mode** (off,
  3, 10, 30, 60, 120 s) and **sub-only mode**. Deleted messages disappear for viewers but are kept,
  marked deleted, for the logs.
- **Emotes:** each channel has up to **5 free emotes** (anyone may use them in that channel's chat)
  and **10 sub emotes** (that channel's subscribers may use them in any Bustin.tv chat). An emote
  code is the channel's **emote prefix** (2–6 lowercase letters, picked once, unique) plus a name
  (1–15 letters or digits, starting with a capital): `zugLol`. Upload PNG or GIF, at most 128 KB and
  112×112 px, checked by its file header. Emotes work at once. Any viewer can **report** one; admins
  see reports in the Control Panel and delete emotes there.
- **Badges:** streamer, mod, sub, admin.

### Chips: Bustin On and subs
- **Chips move to the streamer**, minus a **house cut** (`bustinHouseCutBp`, default 1000 = 10 %,
  0–5000). The giver pays the full amount; the streamer gets `amount − floor(amount × cut / 10 000)`.
  These count toward the season.
- **Daily give limit:** chips one person may give in Bustin On and subs together in any rolling
  24 h (`bustinDailyGiveLimit`, default 25,000, 0 = no limit). Checked in the same transaction as
  the move.
- **Bustin On:** amount ≥ `bustinMinDonation` (default 100), message ≤ 200 characters (optional).
  Everyone on the channel page sees a spitball fly from the chat panel and splat on the player with
  "<name> busted <amount> chips: <message>" for 7 s. Splats queue, one at a time. It also appears in
  chat as a highlighted line.
- **OBS overlay:** each channel has a secret overlay link (`/bustin/overlay.html#<overlay key>`,
  32 random bytes, resettable) to add as an OBS Browser Source (1920×1080, transparent). It shows the
  same splats, so they are in the stream itself. The dashboard has **Test splat**.
- **Subs:** one payment, valid **until the current season ends**. The streamer sets the price between
  `bustinSubMin` (default 1,000) and `bustinSubMax` (default 50,000). A price change only affects new
  subs. A sub unlocks the channel's sub emotes, a sub badge, and chatting in sub-only mode. Chat
  shows "<name> subscribed!".
- **Rules for both:** a season must be running; giver and streamer must be different people; the
  streamer is entered in the casino (`casino.enter`) when they create their channel and when they go
  live, so they always have a wallet; never below zero.
- **Ledger kinds:** `bustin_give` (the giver, negative) and `bustin_get` (the streamer, positive).
  The `ref` is `bustin:donation:<id>` or `bustin:sub:<id>`. The house cut is the gap between them
  and shows in the Control Panel takings.

### Logging (owner's requirement)
Every Bustin.tv action writes an append-only row to the casino `events` table (type `bustin.<event>`) **and** a pino JSON
line with `component: "bustin"`, `event`, `eventId`, `user`, `channel` and the details, like the
casino's events. It can be read in the Control Panel's Logs page, `/data/logs/portal.log`, and
`GET /api/admin/bustin/events?after=<id>`.

- **Streaming:** `channel.create`, `channel.edit` (before/after), `channel.key.reset`,
  `channel.overlay.reset`, `channel.disable` / `channel.enable` (admin), `relay.publish` (allowed or
  refused, with `reason`: `key`, `disabled`, `full`, `unknown-channel`,
  plus IP and protocol), `stream.start` (path, video codec, size, fps, audio codec),
  `stream.end` (duration, `reason`: `ended`, `kicked`, `key-reset`, `admin`, peak viewers, bytes
  received), `stream.kick` (admin), `relay.api.error`.
- **Chips:** `donation` (giver, streamer, amount, cut, net, message, balances before and after for
  both), `sub` (same fields, price, season), `give.rejected` (reason: `season`, `self`, `amount`,
  `minDonation`, `price`, `limit`, `funds`, `rate`).
- **Chat:** `chat.message` (message id, channel, user, text), `chat.delete`, `chat.timeout`
  (duration), `chat.ban`, `chat.unban`, `chat.slow`, `chat.subonly`, `chat.mod.add`,
  `chat.mod.remove`, `chat.rejected` (reason: `rate`, `slow`, `subonly`, `timeout`, `banned`, `length`).
- **Emotes:** `emote.upload` (with its SHA-256), `emote.delete` (by streamer or admin), `emote.report`,
  `emote.report.dismiss`.
- **Follows:** `follow`, `unfollow`.
- **Chat log storage:** every chat message is kept in `bustin_chat` for **180 days**, deleted ones
  included. Admins can search a channel's chat log by date and user in the Control Panel; streamers
  see their channel's moderation actions on the dashboard.

### Logo and look
- The owner's logo (glossy blue "Bustin", white splat on the i, green ".tv" pill) moves from the repo
  root `image.png` to `docs/bustin-previews/logo-original.png`. Served copies go in
  `src/portal/public/img/bustin/`: `logo.png` (300 px wide), `logo@2x.png`, `splat.png` (the splat
  alone, also used for the spitball and the favicon) and an 88×31 badge.
- Colours from the logo: glossy blue headers and tabs, the green pill colour for Go Live, Follow
  and Subscribe, white panels with navy outlines. LIVE badges are red. CSS prefix `bt-`.

## Open questions
None blocking. Defaults chosen by Claude that the owner may change at review: the category list,
emote counts (5 free, 10 sub), size limits, chat retention (180 days), house cut and limits.

## Steps

### [x] 1. Relay: HTTP auth, RTMP input, Bustin paths, API (`relay/`)
`mediamtx.yml`: `authMethod: http`, `authHTTPAddress` from `RELAY_AUTH_URL` in `.env`;
`rtmp: true` on `:1935`; `api: true` on `${TAILSCALE_IP}:9997`; path `~^bustin/[a-z0-9_]{3,25}$`
with `source: publisher`; HLS origins unchanged. `relay/README.md`: new `.env` keys, `ufw allow
1935/tcp`, `ufw allow in on tailscale0 to any port 9997 proto tcp`, how to check. The test config
keeps internal auth.

### [x] 2. Portal: JWT verify and the relay-auth listener
`src/core/jwt.ts`: `verifyRelayToken(key, token, now)` (ES256, kid, exp, permissions).
`src/portal/relay-auth.ts`: the listener and its decisions (pure function + thin server).
`.env.example`, `docker-compose.yml` (port `${RELAY_AUTH_BIND}:8097`), `main.ts` wiring.
Tests: every allow and refuse case above.

### [x] 3. Store: tables and ledger kinds (casino migration)
`bustin_channels`, `bustin_broadcasts`, `bustin_follows`, `bustin_mods`, `bustin_bans`,
`bustin_chat`, `bustin_emotes`, `bustin_emote_reports`, `bustin_donations`, `bustin_subs`.
Ledger kinds `bustin_give`, `bustin_get`. Settings keys `bustinMaxLive`, `bustinHouseCutBp`,
`bustinDailyGiveLimit`, `bustinMinDonation`, `bustinSubMin`, `bustinSubMax`.

### [x] 4. `src/bustin/bustin.ts`: channels, keys, live state, events
Create and edit channels, keys, overlay keys, the relay-auth publish check, the MediaMTX poller
(start/end broadcasts, kick), viewer beats, follows, the `#event` logger. Tests.

### [x] 5. Chips: Bustin On and subs
`donate()` and `subscribe()` in one casino transaction with the cut, limit, season and self checks.
Tests: books balance, limit across both, season end ends subs, refusals logged.

### [x] 6. Chat: `src/bustin/chat.ts`
SSE per channel, send, rate, slow, sub-only, timeouts, bans, mods, delete, emotes in messages,
splat and sub and live events on the same stream, 180-day prune. Tests.

### [x] 7. Emotes: upload, serve, report
PNG/GIF header check, size and dimension limits, files in `/data/bustin/emotes/`, served at
`/bustin/emote/<id>` with a long cache. Routes accept a larger body only for uploads. Tests.

### [x] 8. Routes: `src/portal/bustin-routes.ts` and the overlay endpoint
Viewer, streamer, mod and admin routes; `/bustin/overlay/events?key=` (no cookie, key only). Tests.

### [x] 9. Navigator: sites, Location bar, Bookmarks
Split `wiki.js` into the browser shell (`navigator.js`) and sites (wiki, Bustin.tv). Desktop shortcut.

### [x] 10. Bustin.tv pages: front page, channel page, player and chat
`bustin.js`, `bustin.css`. The player reuses `tv.js`'s hls.js setup with the channel's path.

### [x] 11. Bustin On, subs, follows and alerts in the page
Spitball animation and splat queue, dialogs, go-live balloons via `os.balloon`.

### [x] 12. Dashboard and the OBS overlay page
`bustin-dashboard.js`, `overlay.html` + `overlay.js`.

### [x] 13. Logo assets
Move and resize the owner's logo; make splat, favicon and badge.

### [x] 14. Control Panel: Bustin.tv tab
Settings, live channels (end stream, disable channel), emote reports, chat log search, events.

### [~] 15. Docs and a full check (docs, typecheck and tests done; the browser check with MediaMTX and OBS is left for the owner)
`docs/bustin-tv.md` (how to stream, rules, logging), README, ARCHITECTURE, AGENTS. `npm run
typecheck`, `npm test`, a browser check with a local MediaMTX and OBS-like ffmpeg publisher.
