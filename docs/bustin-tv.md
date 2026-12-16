# Bustin.tv

Bustin.tv is a live-streaming site inside PolfOS. Any member can go live from OBS. Viewers watch
with a chat beside the player, follow channels, subscribe with chips, and send **Bustin On** gifts.

It opens in PolfNet Navigator at `http://www.bustin.tv`, from the **Bustin.tv** desktop icon or the
Bookmarks bar. The build spec, with every decision, is `docs/specs/bustin-tv.md`.

## Pages

- **Front page** (`http://www.bustin.tv/`): who is live now, and the channels you follow.
- **Channel page** (`http://www.bustin.tv/<channel>`): the player and the chat. Under the player
  are the title, category, viewers, **Follow**, **Subscribe** and **Bustin On**.
- **Dashboard** (`http://www.bustin.tv/dashboard`): make and edit your channel, your stream key,
  emotes, mods, the overlay link and the OBS settings.

## Going live

1. Open the dashboard and make a channel. The name is picked once: 3–25 characters, `a-z 0-9 _`.
2. Copy the **Server** and **Stream key** into OBS (Settings > Stream > Custom). The key is shown
   once. **Reset key** makes a new one and ends any stream using the old one.
3. Use these OBS settings. The relay does not re-encode, so viewers get what OBS sends.
   - H.264 (x264 or NVENC), **B-frames 0** (x264 options: `bframes=0`). The relay refuses B-frames.
   - 2,500–4,500 kbps, keyframe interval 2 s, 720p or 1080p at 30 fps.
   - AAC audio at 160 kbps.
4. Press **Start Streaming**. Followers with PolfOS open get a balloon saying you are live.

At most 5 channels can be live at once (an admin setting). A 6th stream is refused, and OBS shows
a connection error. The dashboard says why.

### The OBS overlay

Bustin On splats can show in the stream itself. Add the dashboard's **overlay link** to OBS as a
Browser Source, 1920×1080. Its background is clear. **Test splat** checks that it works. Keep the
link secret. **Reset** makes a new one.

## Chips

Chips move from the viewer to the streamer, minus a house cut (10 % by default). They count
toward the season. A season must be running, and you can't give to yourself.

- **Bustin On:** from 100 chips, with a message of up to 200 characters. A spitball flies out of
  chat and splats on the player for 7 seconds. Splats wait their turn.
- **Subscribe:** one payment that lasts until the season ends. The streamer sets the price, from
  1,000 to 50,000 chips. A sub unlocks the channel's sub emotes, a sub badge, and chatting in
  sub-only mode.
- **Daily limit:** one person may give 25,000 chips in any 24 hours, Bustin Ons and subs together.

## Chat

- Each channel has one chat, open whether or not it's live. Messages are up to 300 characters, and
  each person may send 20 messages in 20 seconds.
- The streamer picks **mods**. The streamer, mods and admins can delete messages, time people out
  (1 min, 10 min, 1 h, 24 h), ban and unban, and set **slow mode** or **sub-only mode**.
- **Emotes:** 5 free emotes per channel, which anyone can use in that channel's chat, and 10 sub
  emotes, which subscribers can use in any Bustin.tv chat. A code is the channel's prefix plus a
  name, like `zugLol`. Upload PNG or GIF, at most 128 KB and 112×112 px. Anyone can report one.
- Chat is kept for 180 days, deleted messages included, so admins can read it later.

## For admins

The Control Panel's **Bustin.tv** tab has:

- **Settings:** channels live at once, the house cut, the daily limit, the smallest Bustin On, and
  the sub price range.
- **Live now:** each stream, with **End stream**. The streamer can go live again with the same key.
- **Channels:** every channel, with **Disable** (it goes offline and can't stream) and **Enable**.
- **Reported emotes:** **Delete** or **Keep** (closes the reports).
- **Chat log:** search one channel's chat by words, and click a name to see only that person.
- **Events:** everything Bustin.tv logs, newest first.

Each change made there is also in the **Admin History** tab.

## Logging

Every Bustin.tv action is written to the casino's `events` table (types start with `bustin.`) and
to the portal log with `component: "bustin"`. That covers channels and keys, every publish the
relay allows or refuses, streams starting and ending, gifts and subs (with both balances), chat
and moderation, emotes and follows. Read them in the Control Panel, in `/data/logs/portal.log`, or
at `GET /api/admin/bustin/events` (newest first, `?before=<id>` for older, `?after=<id>` for
oldest first).

## Setup

The relay needs RTMP input and HTTP auth through the portal. Follow step 8 of
[relay/README.md](../relay/README.md), then set these in `.env` on Unraid:

- `RELAY_AUTH_SECRET`: the secret in the relay-auth address (`openssl rand -hex 32`).
- `RELAY_AUTH_PORT`, `RELAY_AUTH_BIND`: where the relay-auth listener listens (default 8097).
- `RELAY_API_URL`: the relay's API over Tailscale, `http://<VPS Tailscale IP>:9997`.
- `BUSTIN_RTMP_URL` (optional): the Server address shown for OBS.
- `BUSTIN_EMOTE_DIR` (optional): where emote files are kept. Default `/data/bustin/emotes`.
