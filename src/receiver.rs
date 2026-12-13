//! A single foreground TV connection. Only verified TLS application data reaches SendInput.
use crate::{
    bindings::{self, Action, Compiled, InputEvent as Event, Plan},
    protocol::{parse, ClientMessage as Msg},
    tv, win, Result,
};
use rustls::{
    pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer},
    server::WebPkiClientVerifier,
    RootCertStore, ServerConfig, ServerConnection, StreamOwned,
};
use serde_json::Value;
use std::{
    collections::HashMap,
    io::{Read, Write},
    net::{IpAddr, Ipv4Addr, TcpListener, TcpStream},
    sync::Arc,
    time::Duration,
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

#[derive(Default)]
struct Held(HashMap<u16, Vec<Event>>);
impl Drop for Held {
    fn drop(&mut self) {
        for up in self.0.values() {
            win::input::send(up);
        }
    }
}

fn route(msg: Msg, compiled: &Compiled, held: &mut Held, display: Option<u32>) -> Option<u8> {
    let send = |events: &[Event]| {
        win::input::send(events);
    };
    match msg {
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
                            if let Err(err) = win::proc::steam() {
                                eprintln!("{err}")
                            }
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

fn session(socket: TcpStream, config: Arc<ServerConfig>, bindings: &Compiled, display: Option<u32>) -> Result<()> {
    socket.set_nodelay(true)?;
    socket.set_read_timeout(Some(Duration::from_secs(8)))?;
    socket.set_write_timeout(Some(Duration::from_secs(4)))?;
    let mut stream = StreamOwned::new(ServerConnection::new(config)?, socket);
    let mut held = Held::default();
    loop {
        // One length byte, then one input frame. Zero is a keepalive with no input effect.
        let mut len = [0];
        stream.read_exact(&mut len)?;
        if len[0] == 0 {
            stream.write_all(&[0])?;
            stream.flush()?;
            continue;
        }
        let mut bytes = [0; 5];
        let frame = bytes.get_mut(..len[0] as usize).ok_or("Frame too long")?;
        stream.read_exact(frame)?;
        let msg = parse(frame).map_err(|_| "Unknown or malformed input")?;
        if let Some(reply) = route(msg, bindings, &mut held, display) {
            stream.write_all(&[reply])?;
            stream.flush()?;
        }
    }
}

pub fn run(pair: &Value, settings: &Value) -> Result<()> {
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
    let listener = TcpListener::bind((pc, tv::PORT))?;
    println!("Couch Remote listening on {pc}:{} for {tv} only. Stop with Ctrl+C.", tv::PORT);
    loop {
        let (socket, peer) = listener.accept()?;
        if peer.ip() != IpAddr::V4(tv) {
            continue;
        }
        win::screens::refresh();
        if let Err(err) = session(socket, tls.clone(), &compiled, display) {
            eprintln!("Session ended: {err}")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustls::{ClientConfig, ClientConnection};
    fn pair() -> tv::Pair {
        tv::pair("10.0.0.1".parse().unwrap(), "10.0.0.2".parse().unwrap(), 2).unwrap()
    }

    // Exchange TLS records entirely in memory. No live socket, desktop input or TV.
    fn handshake(p: &tv::Pair, identity: Option<&Value>) -> Result<()> {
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
        let mut client = ClientConnection::new(config.into(), "10.0.0.1".try_into()?)?;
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
}
