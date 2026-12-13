//! Binary messages between the TV app (`main.js`) and the PC. Integers are little-endian.

/// A message the TV sends in a binary TLS frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClientMessage {
    /// 0x00: move the pointer by a delta.
    PositionRelative { dx: i16, dy: i16 },
    /// 0x01: move the pointer to a point on a 1920x1080 grid.
    PositionAbsolute { x: u16, y: u16 },
    /// 0x02: scroll wheel delta as the TV reports it.
    Wheel { delta: i16 },
    /// 0x03: the TV shows (true) or hides (false) its pointer.
    Visible(bool),
    /// 0x04: a remote key went down or up.
    Key { code: u16, down: bool },
    /// 0x05: one UTF-16 code unit typed on the TV keyboard.
    Unicode(u16),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ParseError {
    Empty,
    InvalidLength(u8),
    Unknown(u8),
}

fn i16_at(p: &[u8], i: usize) -> i16 {
    i16::from_le_bytes([p[i], p[i + 1]])
}

fn u16_at(p: &[u8], i: usize) -> u16 {
    u16::from_le_bytes([p[i], p[i + 1]])
}

/// Parses one binary frame payload.
pub fn parse(p: &[u8]) -> Result<ClientMessage, ParseError> {
    let kind = *p.first().ok_or(ParseError::Empty)?;
    let need = match kind {
        0x00 | 0x01 => 5,
        0x02 | 0x05 => 3,
        0x03 => 2,
        0x04 => 4,

        other => return Err(ParseError::Unknown(other)),
    };
    if p.len() != need {
        return Err(ParseError::InvalidLength(kind));
    }
    Ok(match kind {
        0x00 => ClientMessage::PositionRelative { dx: i16_at(p, 1), dy: i16_at(p, 3) },
        0x01 => ClientMessage::PositionAbsolute { x: u16_at(p, 1), y: u16_at(p, 3) },
        0x02 => ClientMessage::Wheel { delta: i16_at(p, 1) },
        0x03 => ClientMessage::Visible(p[1] != 0),
        0x04 => ClientMessage::Key { code: u16_at(p, 1), down: p[3] & 0x01 == 0x01 },
        _ => ClientMessage::Unicode(u16_at(p, 1)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_every_message_main_js_sends() {
        assert_eq!(parse(&[0x00, 0xFE, 0xFF, 0x03, 0x00]), Ok(ClientMessage::PositionRelative { dx: -2, dy: 3 }));
        assert_eq!(parse(&[0x01, 0xC0, 0x03, 0x1C, 0x02]), Ok(ClientMessage::PositionAbsolute { x: 960, y: 540 }));
        assert_eq!(parse(&[0x02, 0x9C, 0xFF]), Ok(ClientMessage::Wheel { delta: -100 }));
        assert_eq!(parse(&[0x03, 0x01]), Ok(ClientMessage::Visible(true)));
        assert_eq!(parse(&[0x03, 0x00]), Ok(ClientMessage::Visible(false)));
        assert_eq!(parse(&[0x04, 0x0D, 0x00, 0x01]), Ok(ClientMessage::Key { code: 0x0D, down: true }));
        assert_eq!(parse(&[0x04, 0xCD, 0x01, 0x00]), Ok(ClientMessage::Key { code: 0x01CD, down: false }));
        assert_eq!(parse(&[0x05, 0xE9, 0x00]), Ok(ClientMessage::Unicode(0x00E9)));
        for opcode in 6..=8 {
            assert_eq!(parse(&[opcode, 1]), Err(ParseError::Unknown(opcode)));
        }
    }

    #[test]
    fn rejects_short_empty_and_unknown_payloads() {
        assert_eq!(parse(&[]), Err(ParseError::Empty));
        assert_eq!(parse(&[0x00, 1, 2, 3]), Err(ParseError::InvalidLength(0x00)));
        assert_eq!(parse(&[0x04, 1, 2]), Err(ParseError::InvalidLength(0x04)));
        assert_eq!(parse(&[0x09]), Err(ParseError::Unknown(0x09)));
    }
}
