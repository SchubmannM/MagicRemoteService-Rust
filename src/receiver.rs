//! A single foreground TV connection. Only verified TLS application data reaches SendInput.
use crate::{
    bindings::{self, Action, Compiled, InputEvent as Event, Plan},
    protocol::{parse, ClientMessage as Msg},
    tv, win, Result,
};
use rustls::{
    pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer},
    server::WebPkiClientVerifier,
    RootCertStore, ServerConfig, ServerConnection,
};
use serde_json::Value;
use std::{
    collections::HashMap,
    io::{Read, Write},
    net::{IpAddr, Ipv4Addr, TcpListener, TcpStream},
    sync::Arc,
    time::{Duration, Instant},
};

// Match webOS Node's conventional TLS groups. ring does not negotiate hybrid post-quantum groups.
#[allow(deprecated)]
fn provider() -> Arc<rustls::crypto::CryptoProvider> {
    rustls::crypto::ring::default_provider().into()
}

pub fn field<'a>(obj: &'a Value, key: &str) -> Result<&'a str> {
    obj[key].as_str().filter(|v| !v.is_empty()).ok_or_else(|| format!("Missing {key} in pairing").into())
}

pub fn tls_config(pair: &Value) -> Result<Arc<ServerConfig>> {
    let mut roots = RootCertStore::empty();
    roots.add(CertificateDer::from_pem_slice(field(pair, "ca")?.as_bytes())?)?;
    let verifier = WebPkiClientVerifier::builder_with_provider(roots.into(), provider()).build()?;
    let chain = vec![CertificateDer::from_pem_slice(field(pair, "cert")?.as_bytes())?];
    let key = PrivateKeyDer::from_pem_slice(field(pair, "key")?.as_bytes())?;
    Ok(Arc::new(
        ServerConfig::builder_with_provider(provider())
            .with_safe_default_protocol_versions()?
            .with_client_cert_verifier(verifier)
            .with_single_cert(chain, key)?,
    ))
}

use std::io::ErrorKind;
use win::guard::{Indicator, Permit, Phase};

#[derive(Default)]
struct Held(HashMap<u16, Vec<Event>>);
impl Drop for Held {
    fn drop(&mut self) {
        self.release();
    }
}
impl Held {
    fn release(&mut self) {
        for (_, up) in self.0.drain() {
            win::input::send(&up);
        }
    }
}

fn route(msg: Msg, compiled: &Compiled, held: &mut Held, display: Option<u32>) -> Option<u8> {
    let send = |events: &[Event]| {
        win::input::send(events);
    };
    match msg {
        Msg::Visible(false) => held.release(),
        Msg::PositionRelative { dx, dy } => send(&[Event::MoveRelative { dx: dx.into(), dy: dy.into() }]),
        Msg::PositionAbsolute { x, y } => {
            if let Some((x, y)) = win::screens::absolute(display, x.min(1919), y.min(1079)) {
                send(&[Event::MoveAbsolute { x, y }])
            }
        }
        Msg::Wheel { delta } => send(&[Event::Wheel { delta: -i32::from(delta) }]),
        Msg::Unicode(unit) => send(&[Event::Unicode { unit, down: true }, Event::Unicode { unit, down: false }]),
        Msg::Key { code, down: false } => {
            if let Some(up) = held.0.remove(&code) {
                send(&up)
            }
        }
        Msg::Key { code, down: true } if code != 405 && !held.0.contains_key(&code) => {
            let app = compiled.has_profiles().then(win::proc::foreground_process_name).flatten();
            match compiled.plan_for(code, app.as_deref())? {
                Plan::Inputs { down, up } => {
                    held.0.insert(code, up.clone());
                    send(down);
                }
                Plan::Actions(actions) => {
                    held.0.insert(code, vec![]);
                    match actions.first()? {
                        Action::Steam => {
                            std::thread::spawn(|| {
                                let _ = win::proc::steam();
                            });
                        }
                        Action::Keyboard => return Some(2),
                    }
                }
            }
        }
        _ => {}
    }
    None
}

/// Decode a length-prefixed byte stream across arbitrary TLS record boundaries.
/// The first application byte must be the authenticated readiness probe.
#[derive(Default)]
struct Decoder {
    pending: Vec<u8>,
    ready: bool,
}
impl Decoder {
    fn push(&mut self, b: u8) -> Result<Option<Option<Msg>>> {
        if self.pending.is_empty() {
            if b == 0 {
                self.ready = true;
                return Ok(Some(None));
            }
            if !self.ready || b > 5 {
                return Err("Invalid frame or missing readiness probe".into());
            }
        }
        self.pending.push(b);
        if self.pending.len() <= self.pending[0] as usize {
            return Ok(None);
        }
        let msg = parse(&self.pending[1..]).map_err(|_| "Malformed input")?;
        self.pending.clear();
        Ok(Some(Some(msg)))
    }
}

fn session(
    mut socket: TcpStream,
    config: Arc<ServerConfig>,
    bindings: &Compiled,
    display: Option<u32>,
    mut poll: impl FnMut(&mut Permit) -> Result<bool>,
    mut permit: Permit,
) -> Result<()> {
    socket.set_nodelay(true)?;
    socket.set_nonblocking(true)?;
    let mut tls = ServerConnection::new(config)?;
    let mut decoder = Decoder::default();
    let mut held = Held::default();
    let mut last_beat = Instant::now();
    let mut buf = [0; 512];
    // Bound the work on each iteration so even a stalled or busy TV cannot starve the stop key.
    while poll(&mut permit)? && last_beat.elapsed() < Duration::from_secs(8) {
        let mut idle = true;
        if tls.wants_write() {
            match tls.write_tls(&mut socket) {
                Ok(0) => break,
                Ok(_) => idle = false,
                Err(e) if e.kind() == ErrorKind::WouldBlock => {}
                Err(e) => return Err(e.into()),
            }
        }
        if tls.wants_read() {
            match tls.read_tls(&mut socket) {
                Ok(0) => break,
                Ok(_) => {
                    idle = false;
                    tls.process_new_packets()?;
                }
                Err(e) if e.kind() == ErrorKind::WouldBlock => {}
                Err(e) => return Err(e.into()),
            }
        }
        match tls.reader().read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                idle = false;
                for &byte in &buf[..n] {
                    match decoder.push(byte)? {
                        Some(None) => {
                            if permit.phase() == Phase::Verifying {
                                permit.advance(Phase::Active, Instant::now())?;
                                if !poll(&mut permit)? {
                                    return Ok(());
                                }
                            }
                            last_beat = Instant::now();
                            tls.writer().write_all(&[0])?;
                        }
                        Some(Some(msg)) => {
                            if permit.phase() != Phase::Active || !poll(&mut permit)? {
                                return Ok(());
                            }
                            if let Some(reply) = route(msg, bindings, &mut held, display) {
                                tls.writer().write_all(&[reply])?;
                            }
                        }
                        None => {}
                    }
                }
            }
            Err(e) if e.kind() == ErrorKind::WouldBlock => {}
            Err(e) => return Err(e.into()),
        }
        if idle {
            std::thread::sleep(Duration::from_millis(2))
        }
    }
    Ok(())
}

pub fn run(pair: &Value, settings: &Value, automatic: bool) -> Result<()> {
    win::proc::require_standard_user()?;
    let pc: Ipv4Addr = field(pair, "pc")?.parse()?;
    let tv: Ipv4Addr = field(pair, "tv")?.parse()?;
    tv::validate(pc, tv, pair["hdmi"].as_u64().ok_or("Missing HDMI")?.try_into()?)?;
    let tls = tls_config(pair)?;
    let (keys, mut errors) = bindings::from_file(settings);
    let (profiles, issues) = bindings::profiles_from_file(settings);
    errors.extend(issues);
    if !errors.is_empty() {
        return Err(errors.join(", ").into());
    }
    let compiled = Compiled::with_profiles(&keys, &profiles);
    let display = settings["display"].as_u64().map(u32::try_from).transpose()?;
    let mut ui = Indicator::open(automatic)?;
    if automatic {
        println!("Automatic HDMI control for {tv}. Ctrl+Alt+F10 stops the receiver until restarted.");
    } else {
        println!("Locked. Ctrl+Alt+F9 authorizes {tv} once for up to 15 minutes. Ctrl+Alt+F10 stops immediately.");
    }
    loop {
        ui.idle();
        let mut permit = if automatic { Permit::automatic() } else { Permit::new(Instant::now()) };
        let mut poll = |p: &mut Permit| ui.poll(p, tv);
        let attempt = (|| -> Result<()> {
            while permit.phase() == Phase::Locked {
                if !poll(&mut permit)? {
                    return Ok(());
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            if !poll(&mut permit)? {
                return Ok(());
            }
            let listener = TcpListener::bind((pc, tv::PORT))?;
            listener.set_nonblocking(true)?;
            while poll(&mut permit)? {
                match listener.accept() {
                    Ok((socket, peer)) if peer.ip() == IpAddr::V4(tv) => {
                        drop(listener);
                        // Recheck synchronously before accepting an automatic connection.
                        if automatic && !win::guard::local_unlocked() {
                            return Ok(());
                        }
                        permit.advance(Phase::Verifying, Instant::now())?;
                        win::screens::refresh();
                        return session(socket, tls.clone(), &compiled, display, poll, permit);
                    }
                    Ok(_) => {}
                    Err(e) if e.kind() == ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(60)),
                    Err(e) => return Err(e.into()),
                }
            }
            Ok(())
        })();
        if !automatic || ui.stopped() {
            return attempt;
        }
        ui.idle();
        // Network may be unavailable at sign-in. Always retry on the paired
        // interface only. Never retry a session or send input on an old socket.
        std::thread::sleep(Duration::from_millis(if attempt.is_err() { 500 } else { 200 }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustls::{ClientConfig, ClientConnection};
    fn pair() -> tv::Pair {
        tv::pair("10.0.0.1".parse().unwrap(), "10.0.0.2".parse().unwrap(), 2).unwrap()
    }

    fn client(p: &tv::Pair, identity: Option<&Value>) -> Result<ClientConnection> {
        let mut roots = RootCertStore::empty();
        roots.add(CertificateDer::from_pem_slice(field(&p.service, "ca")?.as_bytes())?)?;
        let builder = ClientConfig::builder_with_provider(provider()).with_safe_default_protocol_versions()?.with_root_certificates(roots);
        let config = if let Some(id) = identity {
            builder.with_client_auth_cert(
                vec![CertificateDer::from_pem_slice(field(id, "cert")?.as_bytes())?],
                PrivateKeyDer::from_pem_slice(field(id, "key")?.as_bytes())?,
            )?
        } else {
            builder.with_no_client_auth()
        };
        Ok(ClientConnection::new(config.into(), "10.0.0.1".try_into()?)?)
    }

    // Exchange TLS records entirely in memory. No live socket, desktop input or TV.
    fn handshake(p: &tv::Pair, identity: Option<&Value>) -> Result<()> {
        let mut client = client(p, identity)?;
        let mut server = ServerConnection::new(tls_config(&p.receiver)?)?;
        for _ in 0..10 {
            let mut buf = Vec::new();
            client.write_tls(&mut buf)?;
            server.read_tls(&mut &buf[..])?;
            server.process_new_packets()?;
            buf.clear();
            server.write_tls(&mut buf)?;
            client.read_tls(&mut &buf[..])?;
            client.process_new_packets()?;
            if !server.is_handshaking() && !client.is_handshaking() {
                return Ok(());
            }
        }
        Err("handshake incomplete".into())
    }
    #[test]
    fn only_paired_client_can_connect() {
        let p = pair();
        handshake(&p, Some(&p.service)).unwrap();
        assert!(handshake(&p, None).is_err());
        assert!(handshake(&p, Some(&pair().service)).is_err());
        assert!(tls_config(&Value::Null).is_err());
    }

    #[test]
    fn polling_loop_stops_even_with_an_open_client() -> Result<()> {
        // Real loopback TLS, fake authorization, no input bindings or desktop events.
        let p = pair();
        let tls = tls_config(&p.receiver)?;
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let socket = TcpStream::connect(listener.local_addr()?)?;
        let (server, _) = listener.accept()?;
        socket.set_read_timeout(Some(Duration::from_secs(5)))?;
        let mut stream = rustls::StreamOwned::new(client(&p, Some(&p.service))?, socket);
        let (stop, signal) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            let now = Instant::now();
            let mut permit = Permit::new(now);
            permit.advance(Phase::Waiting, now).unwrap();
            permit.advance(Phase::Verifying, now).unwrap();
            let mut stopped = false;
            session(
                server,
                tls,
                &Compiled::new(&Default::default()),
                None,
                |p| {
                    if signal.try_recv().is_ok() {
                        assert_eq!(p.phase(), Phase::Active);
                        stopped = true;
                        return Ok(false);
                    }
                    Ok(now.elapsed() < Duration::from_secs(6))
                },
                permit,
            )
            .unwrap();
            assert!(stopped);
        });
        stream.write_all(&[0])?;
        stream.flush()?;
        let mut response = [1];
        stream.read_exact(&mut response)?;
        assert_eq!(response, [0]);
        stop.send(()).unwrap();
        worker.join().unwrap();
        Ok(())
    }

    #[test]
    fn no_data_before_probe_and_no_partial_input() {
        let mut d = Decoder::default();
        assert!(d.push(4).is_err());
        assert_eq!(d.push(0).unwrap(), Some(None));
        for b in [4, 4, 13, 0] {
            assert_eq!(d.push(b).unwrap(), None)
        }
        assert_eq!(d.push(1).unwrap(), Some(Some(Msg::Key { code: 13, down: true })));
        assert!(d.push(6).is_err());
    }
}
