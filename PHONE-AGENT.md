# Shared OneWiFi management

Keep the desktop agent running and the PC awake. Both screens use the same device list, approvals and expiry times. The phone must be able to reach the PC on home Wi-Fi. No profile transfer or Cloudflare setup is needed.

1. Install OneWiFi.apk over the existing Android app. Leave the standalone phone agent stopped.
2. Open [System on the PC](http://localhost:4000/#system) and leave **Phone access** visible.
3. On Android, open **Manage with PC** on the connection screen or under **System**. Tap **Find my PC**.
4. Check that both screens show the same verification text. If they match, click **Allow this phone** on the PC and tap **Finish connection** on Android within two minutes. Deny unexpected requests. If prompted, use your PC console login.
5. Open **Approval** on either screen to review waiting devices, manage timers or view **History**. New devices can have brief access before detection.

OneWiFi stores authorization on the phone and tries to find the same PC again if its address changes. Use **Revoke phone access** on the PC if the phone is lost.

Discovery uses UDP port 4000 on home Wi-Fi. If discovery is unavailable, choose **Enter the PC address instead**, use the address shown on the PC and tap **Request access**. Both paths require access to the PC on TCP port 4000. Keep these ports private to your home network. **Show manual link code** is a fallback for older apps.

## Optional Cloudflare setup for existing standalone profiles

Keep standalone monitoring stopped while the desktop is running. These settings apply only to a previously imported phone profile.

Cloudflare receives router availability, counts and random request IDs. Credentials, MAC addresses and names stay local. Each Worker and D1 database serves one installation. The phone enforces access locally even if Cloudflare is unavailable.

1. In the `cloudflare` directory, sign in with `npx wrangler login` and run `npx wrangler d1 create onewifi`. Copy the resulting database ID into `wrangler.toml`.
2. Run `npx wrangler d1 execute onewifi --remote --file=schema.sql` and `npx wrangler deploy`. Requests are rejected until their corresponding secrets exist.
3. Generate two different random 64-character hex strings in a password manager. Set them privately with `npx wrangler secret put AGENT_TOKEN` and `npx wrangler secret put ADMIN_TOKEN`. Enter only the agent token and the HTTPS workers.dev origin on the phone. Keep the admin token off the phone.
4. An authenticated admin can use `GET /status` and `POST /grant` on that Worker with `Authorization: Bearer <ADMIN_TOKEN>`. The grant body is JSON such as `{"id":"<current pending ID>","minutes":60}`. Match the random ID to the device on the phone. Requests are accepted for 1 to 1440 minutes. A queued grant still needs confirmation from both routers. The phone syncs roughly every 30 seconds.

The phone uses standard approval and MAC filtering. Pending devices can receive one hour locally. Existing bound timed rules carry their expiry. Unused desktop guest codes, automatic portal prompts and the rest of the PC dashboard are outside this handoff. Detection and filtering take time. The service stops on Wi-Fi loss and needs a manual start after restart, force-stop or reboot. Check both router statuses after reconnecting. While the service is stopped, new restrictions and expirations cannot be applied.
