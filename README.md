# Couch Remote

Experimental Windows and webOS fork of [MagicRemoteService-Rust v3.3.1](https://github.com/roko-tech/MagicRemoteService-Rust/tree/v3.3.1). Use an LG Magic Remote as a mouse and keyboard on one PC HDMI input.

**Hardware status** — tested with local fixtures only. The C6, webOS 26, overlay permissions, remote keys, standby and Homebrew Channel deployment still need device testing. Building this project does not deploy anything. Keep the LG Developer Mode app off a SlopBro-rooted TV. See the [SlopBro warning](https://github.com/throwaway96/slopbro/blob/main/wwwroot/autoroot.sh#L325).

## What changed

- A Windows process runs as the interactive user, manually or from a per-user sign-in shortcut. It rejects elevation and service accounts. No service, startup task, registry changes, desktop switching, HTTP settings server, discovery listener or automatic firewall changes.
- An offline packager creates a private IPK for manual homebrew deployment. No TV account, SSH key, CLI import, Developer Mode renewal, root API calls or remote installer.
- One private PC IPv4 address and one TV peer. Both sides authenticate with per-pair TLS certificates. No open mode or cleartext input protocol. Windows protects its pairing with current-user DPAPI. The temporary CA signing key is discarded after issuance. TLS uses conventional cryptography via ring.
- Automatic mode uses the original project's TV-local SSAP subscription and background listener. Manual mode opens the subscription only for a session. Neither mode suppresses the screensaver, changes TV audio, or sends automatic wake or shutdown commands.

## Automatic HDMI control

After [pairing and deployment](#later-setup-only-when-ready), configure both ends once. Building, opening the settings panel and creating a package do not register either startup action.

Automatic mode treats the paired TV as a trusted input device while your Windows session is active, local and unlocked. The HDMI check runs on the TV. Anyone with control of the TV and its credentials could send input outside that check. Lock Windows when unattended. Manual mode is available if you prefer to approve individual sessions.

1. In `CouchRemote.ps1`, select **Enable at sign-in** and confirm. This creates a [current-user Startup shortcut](https://support.microsoft.com/en-us/windows/configure-startup-applications-in-windows-115a420a-0bff-4a6f-90e0-1934c844e473) to the built executable with `run-auto`. Keep that executable in place. Select **Start automatic** for the current sign-in or to try it without enabling startup.
2. On the TV open Couch Remote once, select **Enable automatic HDMI** and approve the TV access prompt if it appears. The service requests only `READ_RUNNING_APPS`. It waits for the first foreground report before saving automatic mode. Back cancels pending setup.
3. With the PC signed in and unlocked, switch to the paired HDMI input. The TV waits for a live signal on that exact port before contacting the PC. It authenticates the PC and verifies the foreground input again before requesting the overlay. A single-use launch ticket ties the overlay to that connection. There is no F9 step or 15-minute cutoff. Switching away closes the connection and releases held inputs. The PC returns to waiting.
4. **Back → OK** stops the current session until you switch away and back. **Ctrl+Alt+F10** stops the Windows receiver until you start it again or sign in again. Locking Windows drops the connection. If the PC input stays selected, automatic mode can reconnect after unlock. The TV saves a deliberate stop so it survives a service restart.
5. To revert, select **Disable automatic HDMI** in the TV app, **Remove from startup** in the Windows panel, and **Ctrl+Alt+F10** to exit any running receiver. Removing the shortcut alone affects future sign-ins.

### How the TV detects an input change

Like [upstream v3.3.1](https://github.com/roko-tech/MagicRemoteService-Rust/blob/01ee9629be209f9c1a204621979d65ecff2b891b/tv/service/service.js#L478-L616), the service connects to `127.0.0.1:3000` on the TV, saves the SSAP client key and subscribes to `ssap://com.webos.applicationManager/getForegroundAppInfo`. This replaces the direct Luna foreground call that an ordinary service could not make on the tested C6. The overlay and automatic listener share one subscription. Switching away closes even a pending PC connection. SSAP stays on the TV. PC traffic uses a separate mutually authenticated TLS connection.

Automatic mode holds a [webOS service activity](https://webostv.developer.lge.com/develop/references/webos-service-reference) while listening. It also registers one [persistent recovery activity](https://webostv.developer.lge.com/develop/references/activity-manager) at a one-minute interval. The activity requests no power lock and does not poll HDMI. It lets webOS restart the listener if the service exits. A WebSocket heartbeat detects a silent connection. If SSAP drops, PC control stops and the listener retries after 5, 10, 20, 40 and then 60 seconds. Temporary SSAP errors such as a 503 keep the saved permission and recovery activity. An explicit permission denial or a request to pair again stops automatic monitoring. Enable it again to approve a new pairing.

The listener subscribes to `com.webos.service.eim/getAllInputStatus` on the selected input. Automatic control waits for the paired port to report both `activate` and `hdmiSignalExist` as true. If the TV never reports a positive signal, automatic mode stays idle. Losing the signal ends control and cancels any pending PC connection. The listener waits for the signal to return. If webOS cancels the subscription, the listener discards the old signal status, closes any automatic connection and resubscribes after a delay. A fresh positive report is required to reconnect.

If the PC is starting, an established connection drops or the overlay loses focus, the TV retries while the same input stays selected and has a signal. The delay increases from 5 to 60 seconds and resets after 30 seconds of active control or an input change. Switching away or choosing Stop cancels pending retries. A rejected PC certificate ends the attempt without retrying. Each new session requires a fresh authenticated connection and a fresh HDMI signal check. Rapid input changes can reuse the overlay window, but old input batches and late responses cannot carry over.

If the overlay fails to start control twice in a row, the listener stops launching it until you switch away and back. A working session resets this limit. Silent retries while waiting for HDMI status or a PC connection do not count. The count resets if webOS restarts the service.

If webOS switches the foreground from the paired input to Couch Remote itself or reports a blank app ID, the listener closes the connection and saves a pause. This keeps the overlay from launching repeatedly as it closes and reveals HDMI again. To resume, open Home or another input, then select the paired HDMI input. If this happens every time, leave automatic mode off on that TV.

In both modes, Windows shows a connection notice for five seconds. Control continues after the notice disappears. **Ctrl+Alt+F10** still stops the receiver. Manual approval prompts keep their own countdowns.

If several devices share a soundbar or HDMI switch, the TV reports the common HDMI port. Couch Remote cannot identify the downstream device by that port alone.

## Manual sessions

Leave sign-in and automatic HDMI disabled for this mode.

1. After pairing, choose **Start manual** on Windows. The receiver exits after two minutes if left locked.
2. On the PC keyboard press **Ctrl+Alt+F9**. The paired TV has 60 seconds to connect and eight seconds to complete verification. The listener closes on accepting that connection.
3. Open **Couch Remote** on the TV. Select **Connect on HDMI n** to request that input after mutual TLS succeeds. **Wait for HDMI n once** lets you select the input yourself within 45 seconds. Both actions end if verification fails. In this mode switching HDMI alone does nothing.
4. **Back** pauses PC input and opens the controls. Press **OK** on the first item to stop and return to TV control. This closes the overlay and leaves the current input selected. Press Back again instead to resume. Leaving the menu open for 45 seconds ends the session.
5. On the PC, **Ctrl+Alt+F10** stops the receiver even when another app has focus. Ctrl+C in the receiver console also stops it. A Windows session change, disconnect or the 15-minute limit ends authorization. Start and authorize again for another session. Input traffic and additional F9 presses cannot extend it.

## LGMR1 controls

Use the directional pad, OK and a short Back press. The menu works without color or channel keys. [LG's key guide](https://webostv.developer.lge.com/develop/guides/magic-remote) describes limitations across remote models. Long Back can be handled by webOS itself.

| Gesture | Default |
|---|---|
| Point, click, hold click, scroll | Mouse, left click, right click, wheel |
| Hold and move | Drag |
| Arrows, OK in key mode | Arrow keys, Enter |
| Back, then arrows and OK | Stop, keyboard, Steam Big Picture, Escape, close PC window or resume |
| Back while typing | Dismiss keyboard and resume pointer |
| Home, Settings, Power, Volume | Excluded from forwarding. TV handling depends on webOS |

Close PC window sends Alt+F4, which may discard work or show a shutdown dialog on the desktop. On other remotes that deliver color keys, Red, Green and Blue map to close, Steam and keyboard. Yellow exits. Menu shortcuts for close, Steam and Escape use the configured Red, Green and Back bindings.

## What still needs hardware verification

- SSAP approval, writing the client key and settings, background service lifetime, overlay launch, and actual standby and reboot behavior need a hardware trial. A listening port alone does not establish approval. If automatic setup fails, leave it off. Manual control also requires TV authorization for foreground detection.
- Forwarding also requires the configured HDMI input, a positive activation report, no explicit signal loss, and a visible, focused overlay. Losing focus suspends input immediately and closes the overlay after 1.5 seconds. Leaving the input ends the session. The service acknowledges batches in order. A lost acknowledgement closes the session. Windows attempts to release held inputs on pause or disconnect.
- Motion uses LG's [sensor2 API](https://webostv.developer.lge.com/develop/references/magic-remote) with ordinary pointer events as fallback. It requests a faster interval when needed and attempts to restore the previous interval on exit. A crash can prevent restoration. Neither motion behavior nor the on-screen keyboard has been verified on LGMR1 hardware.
- The package requests owner-only access for both configuration files. Actual file ownership, permissions and overlay behavior depend on the homebrew installer and firmware. If the app or service cannot read its own configuration, stop and check ownership before proceeding. The overlay displays a startup error if it cannot load its scripts or pairing data within five seconds. Press **Back** or **OK** to dismiss the error, or wait four seconds for it to close.

## Local build and verification

Use a Windows MSVC Rust toolchain (1.95 or newer), Windows SDK, C++ build tools and Node.js for the tests. Run in an ordinary PowerShell terminal.

```powershell
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
node tests/tv/ssap-frames.test.js tv/service/service.js
node tests/tv/control.test.js
cargo build --release --locked
```

Tests use generated in-memory identities, a simulated SSAP server and webOS activity manager, synthetic TV inputs and a disposable localhost TLS exchange with Node. The exchange never invokes Windows input. The TV regression tests cover missing or lost HDMI signals, canceled subscriptions, foreground changes caused by the overlay, delayed HDMI menu labels, failed launch limits, unreadable configuration, late startup responses, order changes between Stop and subscription cancellation, lost PC heartbeats, SSAP interruptions, and relaunch events on either side of the previous close notification. CI checks the source without publishing releases, binaries or credentials.

## Later setup, only when ready

1. Reserve stable private IPv4 addresses for the PC and TV. Use a trusted network. After building, open `CouchRemote.ps1` from the checkout in an ordinary Windows PowerShell session. Choose **Create private TV package** after entering both addresses and the actual PC HDMI port. The CLI equivalent is `MagicRemoteService.exe package <PC-IP> <TV-IP> <HDMI-number>` from the release directory.
2. Keep `%LOCALAPPDATA%\CouchRemote\CouchRemote.ipk` private. It contains the TV's private key. Transfer it securely using your existing trusted homebrew package management workflow. Use manual IPK installation on the rooted TV. Do not enable Developer Mode or grant this app root access. Delete extra copies of the package after deployment.
3. If an inbound firewall exception is required, review `Firewall.ps1`. Its explicit Allow action targets the built executable, Private profile, TCP 41230, and only the specified PC and TV. Preview from the repository with `.\Firewall.ps1 -Action Allow -PcAddress <PC-IP> -TvAddress <TV-IP> -WhatIf`. Only firewall administration requires elevation. Decline broad Windows firewall prompts. Check for older broad exceptions separately. The script does not change network categories or remove other rules.
4. Choose [automatic HDMI control](#automatic-hdmi-control) or [manual sessions](#manual-sessions). Only approve an expected TV permission prompt. If upgrading from 4.0, remove the old TV app and check for leftover activities first. Generate a fresh package and use matching versions on both ends.

Pairing again generates new certificates and invalidates the previous TV package. Stop the receiver first. A different PC, TV, HDMI port or address requires a new package. A copied package used from the allowed address can impersonate the TV while the receiver is accepting connections. Re-pair if the package may have leaked.

## Local settings

Edit `%LOCALAPPDATA%\CouchRemote\bindings.json` while stopped. Restart to apply bindings and profiles. An empty binding list disables a button. Yellow is reserved. The example below disables Red and maps Play to Space in VLC.

```json
{
  "bindings": { "0x0193": [] },
  "profiles": [{
    "name": "VLC",
    "apps": ["vlc"],
    "bindings": { "0x019F": [{"type":"keyboard","virtualKey":32,"scanCode":57,"extended":false}] }
  }]
}
```

Run `MagicRemoteService.exe displays` to see display IDs. Optional top-level `display` selects the Windows target for absolute coordinates. The TV uses relative gyro movement for the normal pointer. The [binding defaults](src/bindings.rs) list supported codes.

Optional `cursorSpeed` and `scrollSpeed` range from 0.1 to 5.0. `longClick` is 250–5000 milliseconds. Optional `wakeMac` is the PC network adapter MAC as six colon-separated hex octets. It adds a separate **Wake PC** button to the TV app. Only pressing it sends an unencrypted UDP magic packet. Waking a PC grants no authorization. These four settings are embedded at packaging time and require a new pairing and manual TV update.

## Removal

First disable automatic HDMI on the TV and remove the Windows sign-in shortcut as described above. **Disable automatic HDMI** stops the listener, cancels `CouchRemoteHDMIWatch` and the old 4.2 enter/leave activities, and deletes the local `AutomaticHDMI` setting and `SsapClientKey`. If removal reports an error, verify the activities are gone before uninstalling. Stop the receiver. Remove Couch Remote (`org.mrsremote.couch`) from the TV using your homebrew app manager and check for CouchRemoteAutoLaunch and CouchRemoteKeepAlive only if you previously used 4.0. Revoke its SSAP permission in the TV's device settings if available. If you added the narrow firewall rule, remove just that rule with `.\Firewall.ps1 -Action Remove` from an elevated terminal. Remove the per-user CouchRemote data folder and any saved IPKs to discard the credentials. No Windows service needs to be uninstalled.

## License and attribution

GPL-3.0-only. See [LICENSE](LICENSE). Based on the Rust port by [roko-tech](https://github.com/roko-tech/MagicRemoteService-Rust) and [Cathwyler's original project](https://github.com/Cathwyler/MagicRemoteService). Unofficial and unaffiliated with LG.
