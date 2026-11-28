# Stateless APNs Push Relay (`dot-apns-relay`)

Because third-party developers running `dot-mobile-bridge` or `dot-iphone-mcp` locally do not hold the iOS app publisher's Apple APNs `.p8` key, Lock Screen notifications and iOS 17.2+ Live Activity Push-to-Start require either:

1. **Direct `.p8` mode (App Publisher / Self-Built iOS App)**:
   Place your Apple Developer **Apple Push Notifications service (APNs)** `.p8` key at:
   `~/.appstoreconnect/private_keys/AuthKey_APNS_<KEY_ID>.p8`
   (or set `DOT_APNS_KEY_PATH`, `DOT_APNS_KEY_ID`, `DOT_APNS_TEAM_ID`, `DOT_APNS_BUNDLE_ID`).
   Note: App Store Connect API keys (`AuthKey_<ASC_KEY_ID>.p8`) cannot sign APNs pushes; create an APNs-enabled key under *Certificates, Identifiers & Profiles -> Keys*.

2. **Stateless Cloudflare Worker Relay (For App Store Users)**:
   Deploy `worker.mjs` once to Cloudflare Workers with zero database and zero payload logging:

   ```bash
   cd apns-relay
   npx wrangler deploy
   npx wrangler secret put APNS_KEY_ID
   npx wrangler secret put APNS_TEAM_ID
   npx wrangler secret put APNS_BUNDLE_ID         # com.linfengli.dot.mobile
   npx wrangler secret put APNS_FORCE_PRODUCTION  # 1 (required for Production Topic-Specific keys)
   npx wrangler secret put APNS_KEY_P8            # contents of AuthKey_APNS_<KEY_ID>.p8
   ```

   Then point `dot-mobile-bridge` / `dot-iphone-mcp` at the deployed relay (or set `DOT_APNS_RELAY_URL=off` to disable relay usage):

   ```bash
   export DOT_APNS_RELAY_URL="https://dot-apns-relay.<your-subdomain>.workers.dev"
   ```

## Abuse Guardrails & Key Isolation

- **Payload size cap**: Requests larger than 16 KB are rejected with `413 Payload Too Large`.
- **Sliding-window rate limits**: Isolate-local per-IP (`60/min`) and per-`deviceToken` (`30/min`) limits (configurable via `RATE_LIMIT_PER_IP_PER_MIN` and `RATE_LIMIT_PER_TOKEN_PER_MIN`), returning `429` with `Retry-After`.
- **Production routing (`APNS_FORCE_PRODUCTION=1`)**: When using an Apple Developer Production Topic-Specific APNs `.p8` key (which cannot push to `api.sandbox.push.apple.com`), set `APNS_FORCE_PRODUCTION=1` so all valid pushes route to `https://api.push.apple.com`.
- **Zero retention**: The relay verifies format and forwards the ephemeral signal to APNs without logging payloads, device tokens, or user metadata.
