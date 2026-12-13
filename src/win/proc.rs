use super::{last_error, Handle};
use std::{io, path::Path};
use windows_sys::Win32::{Security::*, System::Threading::*, UI::WindowsAndMessaging::*};

fn own_token(access: u32) -> io::Result<Handle> {
    let mut h = std::ptr::null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), access, &mut h) } == 0 {
        return Err(last_error());
    }
    Handle::new(h)
}

pub fn require_standard_user() -> io::Result<()> {
    let token = own_token(TOKEN_QUERY)?;
    let mut buffer = [0u64; 64];
    let mut written = 0;
    unsafe {
        if GetTokenInformation(token.0, TokenUser, buffer.as_mut_ptr().cast(), std::mem::size_of_val(&buffer) as u32, &mut written) == 0 {
            return Err(last_error());
        }
        let sid = (*(buffer.as_ptr().cast::<TOKEN_USER>())).User.Sid;
        if [WinLocalSystemSid, WinLocalServiceSid, WinNetworkServiceSid].iter().any(|kind| IsWellKnownSid(sid, *kind) != 0) {
            return Err(io::Error::other("Service accounts are not supported"));
        }
    }
    let mut e = TOKEN_ELEVATION { TokenIsElevated: 0 };
    let mut len = 0;
    if unsafe { GetTokenInformation(token.0, TokenElevation, &mut e as *mut _ as _, std::mem::size_of_val(&e) as u32, &mut len) } == 0 {
        return Err(last_error());
    }
    if e.TokenIsElevated != 0 {
        return Err(io::Error::other("Run from an ordinary user terminal without elevation"));
    }
    Ok(())
}
pub fn steam() -> io::Result<()> {
    // Fixed URI only. No shell, arguments, or user-supplied command line.
    let result = unsafe {
        windows_sys::Win32::UI::Shell::ShellExecuteW(
            std::ptr::null_mut(),
            windows_sys::w!("open"),
            windows_sys::w!("steam://open/bigpicture"),
            std::ptr::null(),
            std::ptr::null(),
            1,
        )
    };
    if result as isize <= 32 {
        return Err(io::Error::other("Steam URI unavailable"));
    }
    Ok(())
}
pub fn foreground_process_name() -> Option<String> {
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_null() {
            return None;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, &mut pid);
        let h = Handle::new(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)).ok()?;
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        if QueryFullProcessImageNameW(h.0, PROCESS_NAME_WIN32, buf.as_mut_ptr(), &mut len) == 0 {
            return None;
        }
        Path::new(&String::from_utf16_lossy(&buf[..len as usize])).file_stem().map(|s| s.to_string_lossy().into_owned())
    }
}
