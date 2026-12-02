# net-room
Browser push-to-talk voice room that works like a single EchoLink conference, for ham practice nets

## Operating the room

Enter a call sign, tap **Join room**, and allow microphone access. Joining also unlocks browser playback. If the browser suspends audio, tap **Enable audio**. Hold the talk button or hold Space away from a text field. Release to listen. The countdown shows the remaining transmission time. After a timeout, release before pressing again.

The server trims and uppercases call signs and checks a basic prefix, digit and suffix pattern, including common portable designators. This checks syntax only. The first connection keeps its call sign until it leaves or its socket closes. A duplicate gets rejected. Anyone who can reach the hostname can join, listen, speak and send chat. The room holds its roster and floor in memory. Each browser retains its latest 80 activity and chat entries until it leaves.

## Deploy behind Cloudflare Tunnel

Run on the machine hosting the tunnel connector:

```sh
PUBLIC_ORIGIN=https://net.example.com docker compose up -d --build --wait
curl --fail http://127.0.0.1:8796/health
bun scripts/smoke.mjs http://127.0.0.1:8796
```

The container binds to all container interfaces via `BIND_HOST=0.0.0.0`, while Compose publishes only TCP port 8796 on host loopback. In the tunnel's published application routes, point the placeholder hostname **net.example.com** to the HTTP service **http://127.0.0.1:8796**. Set `PUBLIC_ORIGIN` to the actual public HTTPS origin (without a trailing slash) in the Compose environment or a local .env file. Preserve the public Host header and allow WebSocket upgrades on the same route. With that route configured, visit **https://net.example.com** and run:

```sh
bun scripts/smoke.mjs https://net.example.com
```

Run the smoke check while the room is idle. It joins two temporary stations, claims the floor, sends a short audio frame and chat marker, then disconnects. HTTPS (or localhost for testing) is required for browser microphone access.

Set `TALK_LIMIT_SECONDS` in the Compose environment or a local .env file and rerun Compose to change the default 180-second limit. Supported range is 1–86400 seconds.

## Transport and room logic

Bun serves the TypeScript application and a single WebSocket endpoint. An AudioWorklet samples the microphone into 20 ms frames of 16 kHz, mono, signed 16-bit PCM. The relay forwards only frames from the current floor owner. Each listener receives about 256 kbit/s of audio payload during speech. Slow clients may drop frames. Browser playback uses a short Web Audio scheduling buffer. TCP retransmission can add delay on lossy connections.

Control messages, chat and binary audio share the tunnelled connection. No router port forwarding, UDP media, ICE, TURN, SFU, RF equipment or EchoLink account is required. This room has no connection to the EchoLink network. The transport adapter in `src/server.ts` calls the membership, floor and ownership methods in `src/room.ts`. A future bridge can use that interface independently of the browser transport.

## Development

```sh
bun install --frozen-lockfile
bun run lint
bun run test:unit
bun run build
bunx playwright install chromium
bun run test:e2e
bun start
```

Direct starts bind to `127.0.0.1` by default. Set `BIND_HOST` explicitly to override the bind address.

Run `SCREENSHOTS=1 bun run test:e2e` to refresh the eight desktop and phone-width captures under `docs/screenshots`. Browser tests use Chromium fake microphones and inspect non-silent samples at the listener's playback node. All interface labels live in `web/strings.ts`.
