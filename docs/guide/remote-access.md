## Papilot Connect host limit

By default, each account can link one computer for remote access. The host keeps its slot while offline. You can access it from multiple phones, tablets and browsers. Devices that only sync settings do not use a slot.

If you already linked multiple hosts, they can all reconnect. Once you remove a host, the current limit applies if you link it again. To switch to a new host on the default limit, remove all existing hosts under **Settings → Papilot Connect → Linked computers** first. Removing a host ends remote access to it and keeps its local files.

You can remove an online computer without shutting it down first. If Papilot asks you to retry, check **Linked computers** and retry only if the computer is still listed.

## Local network access

To open Papilot from a phone or another computer on the same network, without a Papilot Connect account:

1. On the computer running Papilot, open **Settings → Papilot Connect** (or **Settings → Local network access** when Connect is unavailable) and turn on **Local network access**.
2. On the phone or other computer, open one of the listed addresses (for example `http://192.168.1.20:7275`). Only private network addresses are listed.
3. Enter the pairing code shown in Settings. The code works once and expires after 10 minutes; generate a new one for each additional device.

A paired device keeps access for 90 days, or until you revoke it. It is not paired forever: the session expires on its own. Turning access off disconnects devices but keeps them paired, so turning it back on restores every device that is neither revoked nor expired. To remove a device for good, revoke it under **Settings → Papilot Connect → Local network access**. The port defaults to 7275 and can be changed there; changing it disconnects paired devices until they open the new address. Local network access is off by default, works beside Papilot Connect, and its settings can only be changed from the computer itself.

### Exposure and network rules

- **The listener accepts connections on all IPv4 interfaces** (`0.0.0.0`), not only on the private addresses listed in Settings. The list is a convenience, never an access control.
- **Traffic is plain HTTP and pairing does not encrypt it.** Anyone on the path can read it, change it, or steal the session cookie, and that cookie stays valid for 90 days. Enable this only on a network you trust, and turn it off when you are done.
- **Never forward this port on your router and never expose it to the public internet**: no port forwarding, no reverse proxy, no tunnel that publishes it. Use Papilot Connect, Tailscale or an SSH tunnel for access from outside the network.
- **Allow only trusted subnets in your firewall.** Permit the port from the addresses your phone or laptop actually use and drop everything else; shared café, hotel or campus Wi-Fi is not a trusted network.
- **A paired device has full access to every workspace**, exactly like the computer itself. Revoke devices you no longer use.

Repeated wrong pairing codes lock pairing for a few minutes across all devices, and generating a new code does not reset that lockout.

## Headless Linux servers with Papilot Connect

To run Papilot on a headless workstation, GPU node, or remote Linux server without a local browser or desktop environment:

1. Install Papilot on the server (`npm install -g papilot` with Node.js 22.22+, Git, and TeX Live).
2. Sign in and link the server from SSH using the browser device flow:

```sh
papilot connect login --label lab-gpu-1
```

Open the printed URL on your laptop or phone to approve the sign-in. Papilot saves the opt-in Connect configuration in `~/.papilot/connect/config.json`, downloads the pinned `cloudflared` binary automatically, and links this server to your Papilot Connect account.

3. Start Papilot in headless mode, or install it as a background `systemd --user` service:

```sh
# Foreground
papilot --headless

# Background service (Linux systemd --user / macOS launchd)
papilot service install
sudo loginctl enable-linger "$USER"   # Linux: keep running after SSH logout and start on boot
```

Useful management commands:

- `papilot connect status` (`--json` for scripts), `papilot connect link`, `papilot connect unlink`, `papilot connect logout`
- `papilot service status`, `papilot service restart`, `papilot service logs`, `papilot service stop`
- `papilot doctor` checks the installed `systemd --user` / `launchd` service paths and data folder.

Once running, switch to the server from the sidebar computer switcher in Papilot on your laptop, desktop, or phone—or open its remote URL directly. In headless mode (`--headless` / `PAPILOT_HEADLESS=1`, enabled automatically on Linux hosts without `DISPLAY` or `WAYLAND_DISPLAY`), Papilot uses the built-in browser folder picker instead of invoking a desktop dialog.

## How phone and tablet access works

Papilot's server binds **strictly to `127.0.0.1`** on your host computer (Mac, Windows or Linux). Your host keeps your `.tex` files, Git worktrees, TeX distribution and agent sign-ins; your phone or tablet opens the same workspace in Mobile Safari or Chrome over a private **Tailscale** connection (or an SSH tunnel).

Tasks, drafts, PDF notes and in-progress reviews live on the host, so you can start a revision at your desk, walk away, and read the typeset diff, add a follow-up note or click **Accept** from your phone.

## Set up private Tailscale access

1. Install [Tailscale](https://tailscale.com/) on both the computer running Papilot and your phone or tablet, signed in to the same tailnet.
2. Find your host's MagicDNS name (for example `macbook.tailnet-name.ts.net`) and your Tailscale login email (`tailscale status` or the Tailscale app).
3. Configure Papilot with the **exact HTTPS origin** and **owner login**, then expose `127.0.0.1:7274` privately on your tailnet with `tailscale serve`:

```sh
export PAPILOT_PUBLIC_ORIGIN=https://your-host.your-tailnet.ts.net:8443
export PAPILOT_TAILSCALE_LOGIN=you@example.com
papilot service install   # macOS launchd / Linux systemd --user service (or start papilot with these variables set)
tailscale serve --bg --https=8443 http://127.0.0.1:7274
```

4. Open `https://your-host.your-tailnet.ts.net:8443` on your phone or tablet.

### Security and network notes

- **Never enable Tailscale Funnel**: requests arriving on this endpoint act with your workspace permissions. Papilot verifies the `Host`, `Origin` and Tailscale identity headers from the local Tailscale proxy and **refuses public Funnel traffic**.
- **Tailnet HTTP fallback**: if Let's Encrypt certificate provisioning is blocked on your network, you can serve HTTP over the encrypted tailnet (`PAPILOT_PUBLIC_ORIGIN=http://your-host.your-tailnet.ts.net:8081` and `tailscale serve --bg --http=8081 http://127.0.0.1:7274`). Core reading, notes and review work normally; browser APIs that require a secure HTTPS context (such as push notifications and one-tap clipboard buttons) require HTTPS.
- **macOS background sleep**: `papilot service install` runs under `caffeinate -i` after user login so the Mac does not idle-sleep mid-task (`papilot service stop` stops it; logs are in `~/.papilot/service.log` and `service.error.log`).
- **SSH port forwarding (laptop-to-workstation without Tailscale)**: run `ssh -N -L 7274:127.0.0.1:7274 user@your-host` on your client machine and open `http://localhost:7274`.

## Reading and reviewing on a phone or tablet

![Reading, annotating and accepting changes from a phone](../assets/readme-showcase/why-phone.png)

- **Focused tabs**: on narrow screens, **Manuscript** switches between **PDF**, **Notes** and **Git** in the top bar, while a task switches between **Review** and **Chat**.
- **Thumb-friendly review controls**: the current change's **Accept**, **Reject** and **Comment** bar sits at the bottom of the screen, menus open as bottom sheets, and **Crop margins** (or **Fit** in Review options) trims page margins so body text fills the screen width.
- **Touch keyboards and notifications**: on touch keyboards, **Enter** inserts a newline so you do not submit half-written instructions accidentally—tap the send arrow to send. Enable **Settings → Notifications** over HTTPS to get push alerts when an agent asks a question or finishes a PDF review.
- **Verification note**: mobile layouts, bottom sheets, touch selection and Tailscale origin checks are covered by automated browser checks (Chromium and WebKit at 320 px and 390 px); some real-device iOS/Android virtual-keyboard and gesture edge cases remain under ongoing hardware validation.
