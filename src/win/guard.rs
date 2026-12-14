//! Manual authorization or unattended reception on an unlocked local console. All windows and hotkeys belong to the monitoring thread.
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

const CONNECTION_NOTICE: Duration = Duration::from_secs(5);

/// A monotonic deadline for each stage. Neither traffic nor pressing Arm again can extend it.
pub struct Permit {
    phase: Phase,
    until: Option<Instant>,
    automatic: bool,
    notice_until: Option<Instant>,
}
impl Permit {
    pub fn new(now: Instant) -> Self {
        Self { phase: Phase::Locked, until: Some(now + Phase::Locked.limit()), automatic: false, notice_until: None }
    }
    pub fn automatic() -> Self {
        Self { phase: Phase::Waiting, until: None, automatic: true, notice_until: None }
    }
    pub fn phase(&self) -> Phase {
        self.phase
    }
    pub fn remaining(&self, now: Instant) -> Duration {
        self.until.map_or(Duration::MAX, |until| until.saturating_duration_since(now))
    }
    fn show_notice(&self, now: Instant) -> bool {
        if self.phase == Phase::Active {
            self.notice_until.is_some_and(|until| now < until)
        } else {
            // The manual approval prompts have their own short timeouts.
            !self.automatic
        }
    }
    pub fn advance(&mut self, next: Phase, now: Instant) -> Result<()> {
        if self.remaining(now).is_zero()
            || !matches!((self.phase, next), (Phase::Locked, Phase::Waiting) | (Phase::Waiting, Phase::Verifying) | (Phase::Verifying, Phase::Active))
        {
            return Err("Authorization expired or out of sequence".into());
        }
        self.phase = next;
        self.notice_until = (next == Phase::Active).then(|| now + CONNECTION_NOTICE);
        self.until = (!self.automatic || next == Phase::Verifying).then(|| now + next.limit());
        Ok(())
    }
}

fn is_console_unlocked(session: u32, state: WTS_CONNECTSTATE_CLASS, flags: i32, console: u32) -> bool {
    console != u32::MAX && session == console && state == WTSActive && flags == WTS_SESSIONSTATE_UNLOCK as i32
}

// Query the local session on entry and periodically. Notifications also invalidate
// the current socket immediately, even when lock and unlock arrive together.
pub fn local_unlocked() -> bool {
    unsafe {
        let mut buf = null_mut();
        let mut len = 0;
        if WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION, WTSSessionInfoEx, &mut buf, &mut len) == 0 || buf.is_null() {
            return false;
        }
        let ok = if len as usize >= std::mem::size_of::<WTSINFOEXW>() {
            let info = &*buf.cast::<WTSINFOEXW>();
            info.Level == 1 && {
                let s = &info.Data.WTSInfoExLevel1;
                is_console_unlocked(s.SessionId, s.SessionState, s.SessionFlags, WTSGetActiveConsoleSessionId())
            }
        } else {
            false
        };
        WTSFreeMemory(buf.cast());
        ok
    }
}

pub struct Indicator {
    hwnd: HWND,
    title: String,
    stopped: bool,
    next_check: Instant,
}
impl Indicator {
    pub fn stopped(&self) -> bool {
        self.stopped
    }
    fn hide_notice(&mut self) {
        if !self.title.is_empty() {
            unsafe {
                ShowWindow(self.hwnd, SW_HIDE);
            }
            self.title.clear();
        }
    }
    pub fn idle(&mut self) {
        self.hide_notice();
        self.next_check = Instant::now();
    }
    pub fn open(automatic: bool) -> Result<Self> {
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
            let ui = Self { hwnd, title: String::new(), stopped: false, next_check: Instant::now() };
            let mods = MOD_CONTROL | MOD_ALT | MOD_NOREPEAT;
            if (!automatic && RegisterHotKey(hwnd, 1, mods, VK_F9.into()) == 0) || RegisterHotKey(hwnd, 2, mods, VK_F10.into()) == 0 {
                return Err("Cannot reserve required receiver hotkey. Receiver disabled.".into());
            }
            if WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION) == 0 || SetConsoleCtrlHandler(Some(interrupt), 1) == 0 {
                return Err(last_error().into());
            }
            Ok(ui)
        }
    }

    pub fn poll(&mut self, permit: &mut Permit, tv: std::net::Ipv4Addr) -> Result<bool> {
        let mut arm = false;
        let mut changed = false;
        unsafe {
            let mut m: MSG = std::mem::zeroed();
            while PeekMessageW(&mut m, null_mut(), 0, 0, PM_REMOVE) != 0 {
                match m.message {
                    WM_HOTKEY if m.wParam == 1 => arm = true,
                    WM_WTSSESSION_CHANGE => changed = true,
                    WM_HOTKEY | WM_CLOSE | WM_QUIT => self.stopped = true,
                    _ => {
                        TranslateMessage(&m);
                        DispatchMessageW(&m);
                    }
                }
            }
            self.stopped |= INTERRUPT.load(Ordering::Acquire) || (!self.title.is_empty() && IsWindowVisible(self.hwnd) == 0);
            if self.stopped || changed {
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
        if permit.automatic && now >= self.next_check {
            if !local_unlocked() {
                return Ok(false);
            }
            self.next_check = now + Duration::from_millis(500);
        }
        if !permit.show_notice(now) {
            // Keep the window handle, message pump, WTS checks and stop hotkey alive.
            self.hide_notice();
            return Ok(true);
        }
        let label = match permit.phase() {
            Phase::Locked => "Locked  |  Ctrl+Alt+F9 to allow once",
            Phase::Waiting => "Armed  |  Open the TV app",
            Phase::Verifying => "Checking TV certificate",
            Phase::Active => "REMOTE ACCESS ACTIVE",
        };
        let title = if permit.automatic {
            format!("{label}   •   {tv}   •   Ctrl+Alt+F10 stops receiver")
        } else {
            let seconds = permit.remaining(now).as_secs() + 1;
            format!("{label}   •   {tv}   •   {}:{:02}   •   Ctrl+Alt+F10 stops", seconds / 60, seconds % 60)
        };
        if self.title != title {
            if unsafe { SetWindowTextW(self.hwnd, wide(&title).as_ptr()) } == 0 {
                return Err(last_error().into());
            }
            if self.title.is_empty() {
                unsafe {
                    ShowWindow(self.hwnd, SW_SHOWNOACTIVATE);
                }
                if unsafe { IsWindowVisible(self.hwnd) } == 0 {
                    return Err("Cannot display receiver status".into());
                }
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
    fn connection_notice_expires_without_ending_control() {
        let now = Instant::now();
        for mut p in [Permit::new(now), Permit::automatic()] {
            if p.phase() == Phase::Locked {
                assert!(p.show_notice(now));
                p.advance(Phase::Waiting, now).unwrap();
            }
            assert_eq!(p.show_notice(now), !p.automatic);
            p.advance(Phase::Verifying, now).unwrap();
            p.advance(Phase::Active, now).unwrap();
            assert!(p.show_notice(now + Duration::from_secs(4)));
            assert!(!p.show_notice(now + Duration::from_secs(5)));
            assert!(!p.show_notice(now + Duration::from_secs(120)));
            assert_eq!(p.phase(), Phase::Active);
            assert!(!p.remaining(now + Duration::from_secs(120)).is_zero());
        }
    }
    #[test]
    fn console_must_be_local_active_and_unlocked() {
        assert!(is_console_unlocked(1, WTSActive, 1, 1));
        assert!(!is_console_unlocked(1, WTSActive, 0, 1));
        assert!(!is_console_unlocked(2, WTSActive, 1, 1));
        assert!(!is_console_unlocked(1, WTSDisconnected, 1, 1));
        assert!(!is_console_unlocked(1, WTSActive, -1, 1));
        assert!(!is_console_unlocked(1, WTSActive, 1, u32::MAX));
    }
    #[test]
    fn automatic_still_requires_a_timely_handshake() {
        let now = Instant::now();
        let mut p = Permit::automatic();
        assert!(p.advance(Phase::Active, now).is_err());
        p.advance(Phase::Verifying, now).unwrap();
        assert!(p.advance(Phase::Active, now + Duration::from_secs(8)).is_err());
        let mut fresh = Permit::automatic();
        fresh.advance(Phase::Verifying, now).unwrap();
        fresh.advance(Phase::Active, now).unwrap();
        assert!(!fresh.remaining(now + Duration::from_secs(86400)).is_zero());
    }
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
