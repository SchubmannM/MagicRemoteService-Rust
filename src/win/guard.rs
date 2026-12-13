//! One-shot local authorization. All windows and hotkeys belong to the monitoring thread.
use crate::{
    win::{last_error, wide},
    Result,
};
use std::{
    ptr::{null, null_mut},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::HWND,
    System::{
        Console::*,
        RemoteDesktop::*,
        SystemServices::{SS_CENTER, SS_CENTERIMAGE},
    },
    UI::{Input::KeyboardAndMouse::*, WindowsAndMessaging::*},
};
static INTERRUPT: AtomicBool = AtomicBool::new(false);
unsafe extern "system" fn interrupt(_: u32) -> i32 {
    INTERRUPT.store(true, Ordering::Release);
    1
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    Locked,
    Waiting,
    Verifying,
    Active,
}
impl Phase {
    pub fn limit(self) -> Duration {
        Duration::from_secs(match self {
            Self::Locked => 120,
            Self::Waiting => 60,
            Self::Verifying => 8,
            Self::Active => 900,
        })
    }
}

/// A monotonic deadline for each stage. Neither traffic nor pressing Arm again can extend it.
pub struct Permit {
    phase: Phase,
    until: Instant,
}
impl Permit {
    pub fn new(now: Instant) -> Self {
        Self { phase: Phase::Locked, until: now + Phase::Locked.limit() }
    }
    pub fn phase(&self) -> Phase {
        self.phase
    }
    pub fn remaining(&self, now: Instant) -> Duration {
        self.until.saturating_duration_since(now)
    }
    pub fn advance(&mut self, next: Phase, now: Instant) -> Result<()> {
        if self.remaining(now).is_zero()
            || !matches!((self.phase, next), (Phase::Locked, Phase::Waiting) | (Phase::Waiting, Phase::Verifying) | (Phase::Verifying, Phase::Active))
        {
            return Err("Authorization expired or out of sequence".into());
        }
        self.phase = next;
        self.until = now + next.limit();
        Ok(())
    }
}

pub struct Indicator {
    hwnd: HWND,
    title: String,
}
impl Indicator {
    pub fn open() -> Result<Self> {
        unsafe {
            // A non-activating, topmost status strip, independent of the app or the TV.
            let hwnd = CreateWindowExW(
                WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                windows_sys::w!("STATIC"),
                windows_sys::w!("Couch Remote"),
                WS_POPUP | WS_BORDER | SS_CENTER | SS_CENTERIMAGE,
                12,
                12,
                620,
                42,
                null_mut(),
                null_mut(),
                null_mut(),
                null(),
            );
            if hwnd.is_null() {
                return Err(last_error().into());
            }
            let ui = Self { hwnd, title: String::new() };
            let mods = MOD_CONTROL | MOD_ALT | MOD_NOREPEAT;
            if RegisterHotKey(hwnd, 1, mods, VK_F9.into()) == 0 || RegisterHotKey(hwnd, 2, mods, VK_F10.into()) == 0 {
                return Err("Cannot reserve Ctrl+Alt+F9 and Ctrl+Alt+F10. Receiver disabled.".into());
            }
            if WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION) == 0 || SetConsoleCtrlHandler(Some(interrupt), 1) == 0 {
                return Err(last_error().into());
            }
            ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            Ok(ui)
        }
    }

    pub fn poll(&mut self, permit: &mut Permit, tv: std::net::Ipv4Addr) -> Result<bool> {
        let mut arm = false;
        unsafe {
            let mut m: MSG = std::mem::zeroed();
            while PeekMessageW(&mut m, null_mut(), 0, 0, PM_REMOVE) != 0 {
                match m.message {
                    WM_HOTKEY if m.wParam == 1 => arm = true,
                    WM_HOTKEY | WM_CLOSE | WM_QUIT | WM_WTSSESSION_CHANGE => return Ok(false),
                    _ => {
                        TranslateMessage(&m);
                        DispatchMessageW(&m);
                    }
                }
            }
            if INTERRUPT.load(Ordering::Acquire) || IsWindowVisible(self.hwnd) == 0 {
                return Ok(false);
            }
        }
        let now = Instant::now();
        if permit.remaining(now).is_zero() {
            return Ok(false);
        }
        if arm && permit.phase() == Phase::Locked {
            permit.advance(Phase::Waiting, now)?;
        }
        let seconds = permit.remaining(now).as_secs() + 1;
        let label = match permit.phase() {
            Phase::Locked => "Locked  |  Ctrl+Alt+F9 to allow once",
            Phase::Waiting => "Armed  |  Open the TV app",
            Phase::Verifying => "Checking TV certificate",
            Phase::Active => "REMOTE ACCESS ACTIVE",
        };
        let title = format!("{label}   •   {tv}   •   {}:{:02}   •   Ctrl+Alt+F10 stops", seconds / 60, seconds % 60);
        if self.title != title {
            if unsafe { SetWindowTextW(self.hwnd, wide(&title).as_ptr()) } == 0 {
                return Err(last_error().into());
            }
            self.title = title;
        }
        Ok(true)
    }
}
impl Drop for Indicator {
    fn drop(&mut self) {
        unsafe {
            SetConsoleCtrlHandler(Some(interrupt), 0);
            WTSUnRegisterSessionNotification(self.hwnd);
            UnregisterHotKey(self.hwnd, 1);
            UnregisterHotKey(self.hwnd, 2);
            DestroyWindow(self.hwnd);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn one_shot_and_nonrenewable() {
        let now = Instant::now();
        let mut p = Permit::new(now);
        assert!(p.advance(Phase::Active, now).is_err());
        assert!(p.advance(Phase::Verifying, now).is_err());
        p.advance(Phase::Waiting, now).unwrap();
        p.advance(Phase::Verifying, now).unwrap();
        p.advance(Phase::Active, now).unwrap();
        for phase in [Phase::Locked, Phase::Waiting, Phase::Verifying, Phase::Active] {
            assert!(p.advance(phase, now + Duration::from_secs(30)).is_err());
        }
        assert!(p.remaining(now + Duration::from_secs(900)).is_zero());
    }
    #[test]
    fn stale_arm_cannot_authorize() {
        let now = Instant::now();
        let mut p = Permit::new(now);
        p.advance(Phase::Waiting, now).unwrap();
        assert!(p.advance(Phase::Verifying, now + Duration::from_secs(60)).is_err());
    }
}
