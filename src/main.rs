//! Manual, unelevated receiver and offline IPK generation. No install or auto-start path.
use mrs::{receiver, tv, win, Result};
use serde_json::{json, Value};
use std::{
    env, fs,
    io::{self, Write},
    os::windows::fs::OpenOptionsExt,
    path::PathBuf,
};
use windows_sys::Win32::{Foundation::LocalFree, Security::Cryptography::*};

fn dpapi(input: &mut [u8], protect: bool) -> Result<Vec<u8>> {
    let source = CRYPT_INTEGER_BLOB { cbData: input.len().try_into()?, pbData: input.as_mut_ptr() };
    unsafe {
        let mut output = std::mem::zeroed();
        let null = std::ptr::null();
        let ok = if protect {
            CryptProtectData(&source, std::ptr::null(), null, std::ptr::null(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut output)
        } else {
            CryptUnprotectData(&source, std::ptr::null_mut(), null, std::ptr::null(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut output)
        };
        if ok == 0 {
            return Err(io::Error::last_os_error().into());
        }
        let result = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData.cast());
        Ok(result)
    }
}

fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    if args.is_empty() || args[0] == "--help" {
        println!("Couch Remote\n  package <PC-IP> <TV-IP> <HDMI 1-4>  Generate a new pairing and private TV IPK offline\n  run                                Start locked. Ctrl+Alt+F9 arms once, Ctrl+Alt+F10 stops\n  run-auto                           Listen when the local PC is unlocked. Ctrl+Alt+F10 stops\n  displays                           List Windows displays");
        return Ok(());
    }
    win::proc::require_standard_user()?;
    unsafe {
        windows_sys::Win32::UI::HiDpi::SetProcessDpiAwarenessContext(windows_sys::Win32::UI::HiDpi::DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
    if args == ["displays"] {
        for d in win::screens::refresh().all.into_iter().filter(|d| d.active) {
            println!("{}  {}", d.id, d.name)
        }
        return Ok(());
    }
    let dir = PathBuf::from(env::var_os("LOCALAPPDATA").ok_or("Missing LOCALAPPDATA")?).join("CouchRemote");
    fs::create_dir_all(&dir)?;
    // Rotation requires stopping the receiver, so old sessions cannot survive a re-pair.
    let _lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .share_mode(0)
        .open(dir.join("instance.lock"))
        .map_err(|_| "Close the running receiver before pairing or starting another copy")?;
    let state = dir.join("pair.dpapi");
    let file = dir.join("bindings.json");
    match args.as_slice() {
        [cmd, pc, ip, hdmi] if cmd == "package" => {
            let mut p = tv::pair(pc.parse()?, ip.parse()?, hdmi.parse()?)?;
            if file.exists() {
                tune(&mut p, &serde_json::from_slice(&fs::read(&file)?)?)?
            } else {
                tune(&mut p, &json!({}))?
            }
            receiver::tls_config(&p.receiver)?;
            let blob = dpapi(&mut serde_json::to_vec(&p.receiver)?, true)?;
            let package = tv::package(&p);
            let path = dir.join("CouchRemote.ipk");
            if !file.exists() {
                fs::write(&file, serde_json::to_vec_pretty(&json!({"bindings":{},"profiles":[]}))?)?
            }
            let tmp = dir.join("pair.tmp");
            fs::write(&tmp, blob)?;
            let mut out = fs::File::create(&path)?;
            out.write_all(&package)?;
            out.sync_all()?;
            fs::rename(tmp, state)?;
            println!(
                "Old pairing revoked. Private TV package: {}\nProtect it like a password and delete it after manual deployment. No device contacted.",
                path.display()
            );
        }
        [cmd] if cmd == "run" || cmd == "run-auto" => {
            let mut bytes = fs::read(state).map_err(|_| "No local pairing. Use package first.")?;
            let pair: Value = serde_json::from_slice(&dpapi(&mut bytes, false)?)?;
            let settings: Value = serde_json::from_slice(&fs::read(file)?)?;
            receiver::run(&pair, &settings, cmd == "run-auto")?;
        }
        _ => return Err("Unknown arguments. See --help".into()),
    }
    Ok(())
}

fn tune(pair: &mut tv::Pair, settings: &Value) -> Result<()> {
    for (name, default, min, max) in [("cursorSpeed", 1.0, 0.1, 5.0), ("scrollSpeed", 1.0, 0.1, 5.0), ("longClick", 1500.0, 250.0, 5000.0)] {
        let n = settings.get(name).map_or(Some(default), Value::as_f64).ok_or("Expected numeric input setting")?;
        if !(min..=max).contains(&n) {
            return Err(format!("Invalid {name}").into());
        }
        pair.app[name] = json!(n);
    }
    if let Some(mac) = settings.get("wakeMac") {
        let parts = mac.as_str().ok_or("Expected MAC address")?.split(':').collect::<Vec<_>>();
        if parts.len() != 6 || parts.iter().any(|b| b.len() != 2 || !b.bytes().all(|v| v.is_ascii_hexdigit())) {
            return Err("Expected six colon-separated MAC octets".into());
        }
        pair.service["wakeMac"] = mac.clone();
        pair.app["allowWake"] = json!(true);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn wake_is_opt_in_and_tuning_is_bounded() {
        let mut p = tv::pair("10.0.0.1".parse().unwrap(), "10.0.0.2".parse().unwrap(), 2).unwrap();
        tune(&mut p, &json!({})).unwrap();
        assert!(p.service.get("wakeMac").is_none());
        assert!(p.app.get("allowWake").is_none());
        assert!(tune(&mut p, &json!({"longClick":0})).is_err());
        assert!(tune(&mut p, &json!({"wakeMac":"invalid"})).is_err());
        tune(&mut p, &json!({"wakeMac":"02:00:00:00:00:01","cursorSpeed":2.0})).unwrap();
        assert_eq!(p.app["cursorSpeed"], 2.0);
        assert_eq!(p.app["allowWake"], true);
    }
}
