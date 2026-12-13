//! Exercise the real TV TLS bridge against a disposable localhost test fixture.
//! No receiver, webOS calls, desktop events, or pairing files.
use mrs::{receiver, tv};
use rustls::{ServerConnection, StreamOwned};
use std::io::{Read, Write};
use std::net::{Ipv4Addr, TcpListener};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[test]
fn manual_bridge_interoperates_with_rustls() {
    exchange("manual");
}

#[test]
fn automatic_bridge_claims_authenticated_connection() {
    exchange("automatic");
}

fn exchange(mode: &str) {
    let p = tv::pair(Ipv4Addr::new(10, 0, 0, 1), Ipv4Addr::new(10, 0, 0, 2), 2).unwrap();
    let config = receiver::tls_config(&p.receiver).unwrap();
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    let mut child = Command::new("node")
        .args(["tests/tv/tls-fixture.js", &listener.local_addr().unwrap().port().to_string(), mode])
        .stdin(Stdio::piped())
        .spawn()
        .expect("Node is required for bridge tests");
    child.stdin.take().unwrap().write_all(p.service.to_string().as_bytes()).unwrap();
    let start = Instant::now();
    let socket = loop {
        if let Ok((sock, _)) = listener.accept() {
            break sock;
        }
        assert!(start.elapsed() < Duration::from_secs(12), "Fixture timed out");
        std::thread::sleep(Duration::from_millis(20));
    };
    socket.set_nonblocking(false).unwrap();
    socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let mut stream = StreamOwned::new(ServerConnection::new(config).unwrap(), socket);
    let mut ping = [1];
    stream.read_exact(&mut ping).unwrap();
    assert_eq!(ping, [0]);
    stream.write_all(&[0]).unwrap();
    stream.flush().unwrap();
    let mut data = [0; 5];
    stream.read_exact(&mut data).unwrap();
    assert_eq!(data, [4, 4, 13, 0, 1]);
    stream.write_all(&[2]).unwrap();
    stream.flush().unwrap();
    assert!(child.wait().unwrap().success());
}
