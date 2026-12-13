//! Offline per-pair trust. Discard the signing key after issuing two role-specific leaves.
use crate::Result;
use rcgen::{BasicConstraints, CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa, Issuer, KeyPair, KeyUsagePurpose};
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::{json, Value};
use std::net::Ipv4Addr;

macro_rules! tv_files {
    ($($path:literal),* $(,)?) => {
        &[$(($path, include_bytes!(concat!("../tv/", $path)) as &[u8])),*]
    };
}

/// Explicit allowlist of bundled files.
static FILES: &[(&str, &[u8])] = tv_files![
    "app/appinfo.json",
    "app/appstring.json",
    "app/index.html",
    "app/main.js",
    "app/icon.png",
    "app/miniIcon.png",
    "app/largeIcon.png",
    "app/cursor.png",
    "app/MuseoSans-Medium.ttf",
    "app/webOSTVjs-1.2.12/webOSTV-dev.js",
    "app/webOSTVjs-1.2.12/webOSTV.js",
    "app/resources/fr/appinfo.json",
    "app/resources/fr/appstring.json",
    "app/resources/es/appinfo.json",
    "app/resources/es/appstring.json",
    "service/package.json",
    "service/service.js",
    "service/bridge.js",
    "service/automatic.js",
    "app/controls.js",
    "service/services.json",
];

const TEMPLATE_APP_ID: &str = "com.cathwyler.magicremoteservice";

pub const APP: &str = "org.mrsremote.couch";
pub const PORT: u16 = 41230;

pub fn validate(pc: Ipv4Addr, tv: Ipv4Addr, hdmi: u8) -> Result<()> {
    if !pc.is_private() || !tv.is_private() || tv == pc || !(1..=4).contains(&hdmi) {
        return Err("Supply two distinct private IPv4 addresses and HDMI 1-4".into());
    }
    Ok(())
}

pub struct Pair {
    pub receiver: Value,
    pub service: Value,
    pub app: Value,
}

pub fn pair(pc: Ipv4Addr, tv: Ipv4Addr, hdmi: u8) -> Result<Pair> {
    validate(pc, tv, hdmi)?;
    let mut params = CertificateParams::new(Vec::new())?;
    params.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
    params.distinguished_name.push(DnType::CommonName, "Couch Remote pair");
    params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
    let signer = KeyPair::generate()?;
    let ca = params.self_signed(&signer)?.pem();
    let issuer = Issuer::new(params, signer);
    let issue = |name: &str, role| -> Result<_> {
        let mut leaf = CertificateParams::new(vec![name.to_string()])?;
        leaf.distinguished_name.push(DnType::CommonName, name);
        leaf.extended_key_usages = vec![role];
        leaf.key_usages = vec![KeyUsagePurpose::DigitalSignature];
        let key = KeyPair::generate()?;
        Ok((leaf.signed_by(&key, &issuer)?.pem(), key.serialize_pem()))
    };
    let (server, key) = issue(&pc.to_string(), ExtendedKeyUsagePurpose::ServerAuth)?;
    let (client, client_key) = issue("tv.mrs.invalid", ExtendedKeyUsagePurpose::ClientAuth)?;
    let mut bytes = [0; 32];
    SystemRandom::new().fill(&mut bytes).map_err(|_| "No secure randomness")?;
    let capability: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let common =
        json!({"appId":APP,"inputAppId":format!("com.webos.app.hdmi{hdmi}"),"inputId":format!("HDMI_{hdmi}"),"capability":capability,"ip":pc,"port":PORT});
    let mut service = common.clone();
    service["ca"] = json!(ca);
    service["key"] = json!(client_key);
    service["cert"] = json!(client);
    let receiver = json!({"pc":pc,"tv":tv,"hdmi":hdmi,"ca":ca,"cert":server,"key":key});
    Ok(Pair { receiver, service, app: common })
}

pub fn render(pair: &Pair) -> Vec<(String, Vec<u8>)> {
    let mut files = Vec::new();
    for &(path, data) in FILES {
        let bytes = match path {
            "app/appinfo.json" | "service/package.json" | "service/services.json" => String::from_utf8_lossy(data)
                .replace(TEMPLATE_APP_ID, APP)
                .replace("\"1.0.0\"", concat!("\"", env!("CARGO_PKG_VERSION"), "\""))
                .replace("MagicRemoteService", "Couch Remote")
                .into_bytes(),
            _ => data.to_vec(),
        };
        files.push((path.to_owned(), bytes));
    }
    files.push(("app/config.json".into(), pair.app.to_string().into_bytes()));
    files.push(("service/config.json".into(), pair.service.to_string().into_bytes()));
    files
}

pub fn package(pair: &Pair) -> Vec<u8> {
    crate::ipk::build(APP, env!("CARGO_PKG_VERSION"), &render(pair), 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn distinct_credentials_and_target() {
        let p = pair("10.0.0.1".parse().unwrap(), "10.0.0.2".parse().unwrap(), 2).unwrap();
        assert_ne!(p.receiver["key"], p.service["key"]);
        assert!(p.app.get("key").is_none());
        assert_eq!(p.service["inputAppId"], "com.webos.app.hdmi2");
        let files = render(&p);
        assert!(files.iter().all(|(_, data)| !String::from_utf8_lossy(data).contains(p.receiver["key"].as_str().unwrap().lines().nth(1).unwrap())));
        for (path, bytes) in &files {
            if path.ends_with(".json") {
                let _: Value = serde_json::from_slice(bytes).unwrap();
            }
        }
        assert!(package(&p).starts_with(b"!<arch>"));
    }
    #[test]
    fn no_wildcards() {
        let ip = Ipv4Addr::new(192, 168, 0, 9);
        assert!(validate(ip, ip, 2).is_err());
        assert!(validate(Ipv4Addr::UNSPECIFIED, ip, 2).is_err());
        assert!(validate(ip, Ipv4Addr::BROADCAST, 2).is_err());
        assert!(validate(ip, Ipv4Addr::new(192, 168, 0, 10), 0).is_err());
    }
}
