# Couch Remote

Experimental Windows and webOS fork of [MagicRemoteService-Rust v3.3.1](https://github.com/roko-tech/MagicRemoteService-Rust/tree/v3.3.1). Use an LG Magic Remote as a mouse and keyboard on one PC HDMI input.

**Hardware status** — tested with local fixtures only. The C6, webOS 26, overlay permissions, remote keys, standby and Homebrew Channel deployment still need device testing. Building this project does not deploy anything. Keep the LG Developer Mode app off a SlopBro-rooted TV. See the [SlopBro warning](https://github.com/throwaway96/slopbro/blob/main/wwwroot/autoroot.sh#L325).

## What changed

- A manually started Windows process runs as the interactive user. It rejects elevation and service accounts. No service, startup task, registry changes, desktop switching, HTTP settings server, discovery listener or automatic firewall changes.
- An offline packager creates a private IPK for manual homebrew deployment. No TV account, SSH key, CLI import, Developer Mode renewal, root API calls or remote installer.
- One private PC IPv4 address and one TV peer. Both sides authenticate with per-pair TLS certificates. No open mode or cleartext input protocol. Windows protects its pairing with current-user DPAPI. The temporary CA signing key is discarded after issuance. TLS uses conventional cryptography via ring.
- The TV service monitors the foreground app on the TV's own loopback SSAP endpoint. It requests READ_RUNNING_APPS, saves the local SSAP client key and registers background activities for HDMI auto-launch. Only the configured HDMI app can enable forwarding. The overlay also requires a matching signal, visibility and focus. Leaving the input or pausing closes the PC connection.
- No screensaver suppression, audio control, shutdown messages, idle timers, arbitrary command bindings or pairing with a different HDMI input on failure. Wake-on-LAN is opt-in.

## Controls

| Gesture | Default |
|---|---|
| Point, click, hold OK, scroll | Mouse, left click, right click, wheel |
| Arrows, OK, short Back | Arrows, Enter, Escape |
| Hold Back for one second | Exit the overlay |
| Red | Alt+F4, which can close the active program or show the Windows shutdown dialog on the desktop |
| Green | Open Steam Big Picture through the fixed Steam URI |
| Yellow | Pause or resume PC input. While paused, Back exits immediately |
| Blue | Toggle the TV keyboard |
| Channel up and down | Copy and paste |
| Home, Settings, Power, Volume | Excluded from the forwarding list. Actual TV handling depends on webOS |

Pausing stops forwarding. It cannot guarantee that every key passes through a webOS overlay. Exit with Back for full TV navigation. Switching away closes the overlay. Returning to the chosen input can launch it again while the TV service is running.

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

Tests use generated in-memory identities, simulated TV inputs and a disposable localhost TLS exchange with Node. The exchange never invokes Windows input. CI checks the source without publishing releases, binaries or credentials.

## Later setup, only when ready

1. Reserve stable private IPv4 addresses for the PC and TV. Use a trusted network. After building, open `CouchRemote.ps1` from the checkout in an ordinary Windows PowerShell session. Choose **Create private TV package** after entering both addresses and the actual PC HDMI port. The CLI equivalent is `MagicRemoteService.exe package <PC-IP> <TV-IP> <HDMI-number>` from the release directory.
2. Keep `%LOCALAPPDATA%\CouchRemote\CouchRemote.ipk` private. It contains the TV's private key. Transfer it securely using your existing trusted homebrew package management workflow. Use manual IPK installation on the rooted TV. Do not enable Developer Mode or grant this app root access. Delete extra copies of the package after deployment.
3. If an inbound firewall exception is required, review `Firewall.ps1`. Its explicit Allow action targets the built executable, Private profile, TCP 41230, and only the specified PC and TV. Preview from the repository with `.\Firewall.ps1 -Action Allow -PcAddress <PC-IP> -TvAddress <TV-IP> -WhatIf`. Only firewall administration requires elevation. Decline broad Windows firewall prompts. Check for older broad exceptions separately. The script does not change network categories or remove other rules.
4. Choose **Start receiver** or run `MagicRemoteService.exe run` from the release directory. Launch **Couch Remote** on the TV once, review any local permission prompt and select the configured HDMI input. Stop the receiver with Ctrl+C in its console. The launcher can be closed independently.

Pairing again generates new certificates and invalidates the previous TV package. Stop the receiver first. A different PC, TV, HDMI port or address requires a new package. Preserve the private key files only on devices you trust. A compromised TV, a copied package used from the allowed address, or software already running as your Windows user could control that user's desktop. Avoid typing passwords through the remote.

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

Optional `cursorSpeed` and `scrollSpeed` range from 0.1 to 5.0. `longClick` is 250–5000 milliseconds. Optional `wakeMac` is the PC network adapter MAC as six colon-separated hex octets. It enables one unencrypted UDP magic packet on entry to the selected input with no signal. These four settings are embedded at packaging time and require a new pairing and manual TV update.

## Removal

Stop the receiver. Remove Couch Remote (`org.mrsremote.couch`) from the TV using your homebrew app manager and check that its CouchRemoteAutoLaunch and CouchRemoteKeepAlive activities are gone. Revoke its SSAP permission in the TV's device settings if available. If you added the narrow firewall rule, remove just that rule with `.\Firewall.ps1 -Action Remove` from an elevated terminal. Remove the per-user CouchRemote data folder and any saved IPKs to discard the credentials. No Windows service needs to be uninstalled.

## License and attribution

GPL-3.0-only. See [LICENSE](LICENSE). Based on the Rust port by [roko-tech](https://github.com/roko-tech/MagicRemoteService-Rust) and [Cathwyler's original project](https://github.com/Cathwyler/MagicRemoteService). Unofficial and unaffiliated with LG.
