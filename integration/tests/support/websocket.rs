use std::io::{ErrorKind, Read, Write};
use std::net::TcpStream;
use std::time::Duration;

use serde_json::Value;

const READ_TIMEOUT: Duration = Duration::from_secs(25);
const MASK: [u8; 4] = [0x37, 0xfa, 0x21, 0x3d];

#[derive(Debug, PartialEq)]
pub enum Frame {
    Text(Value),
    Close(u16),
}

pub struct WebSocket {
    stream: TcpStream,
    buffer: Vec<u8>,
}

pub fn connect(address: &str, origin: &str, cookie: Option<&str>) -> Result<WebSocket, u16> {
    let mut stream = TcpStream::connect(address).expect("connect to xotero");
    stream
        .set_read_timeout(Some(READ_TIMEOUT))
        .expect("set read timeout");
    let mut request = format!(
        "GET /xotero/web/stream HTTP/1.1\r\nHost: {address}\r\nUpgrade: websocket\r\n\
         Connection: Upgrade\r\nSec-WebSocket-Version: 13\r\n\
         Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nOrigin: {origin}\r\n"
    );
    if let Some(cookie) = cookie {
        request.push_str(&format!("Cookie: {cookie}\r\n"));
    }
    request.push_str("\r\n");
    stream
        .write_all(request.as_bytes())
        .expect("send handshake");
    let mut socket = WebSocket {
        stream,
        buffer: Vec::new(),
    };
    let head = loop {
        if let Some(end) = socket.buffer.windows(4).position(|w| w == b"\r\n\r\n") {
            break String::from_utf8(socket.buffer.drain(..end + 4).collect()).expect("ASCII head");
        }
        assert!(socket.fill(), "handshake ended early");
    };
    let status = head
        .split(' ')
        .nth(1)
        .and_then(|status| status.parse().ok())
        .unwrap_or_else(|| panic!("status line: {head}"));
    if status == 101 {
        Ok(socket)
    } else {
        Err(status)
    }
}

impl WebSocket {
    fn fill(&mut self) -> bool {
        let mut chunk = [0u8; 4096];
        match self.stream.read(&mut chunk) {
            Ok(read) => {
                self.buffer.extend_from_slice(&chunk[..read]);
                read > 0
            }
            Err(error) if error.kind() == ErrorKind::ConnectionReset => false,
            Err(error) => panic!("read from stream: {error}"),
        }
    }

    fn take(&mut self, count: usize) -> Option<Vec<u8>> {
        while self.buffer.len() < count {
            if !self.fill() {
                return None;
            }
        }
        Some(self.buffer.drain(..count).collect())
    }

    fn write_frame(&mut self, opcode: u8, payload: &[u8]) {
        let mut frame = vec![0x80 | opcode];
        match u8::try_from(payload.len()) {
            Ok(length) if length < 126 => frame.push(0x80 | length),
            _ => {
                frame.push(0x80 | 126);
                let length = u16::try_from(payload.len()).expect("short frame");
                frame.extend_from_slice(&length.to_be_bytes());
            }
        }
        frame.extend_from_slice(&MASK);
        frame.extend(
            payload
                .iter()
                .enumerate()
                .map(|(index, byte)| byte ^ MASK[index % 4]),
        );
        self.stream.write_all(&frame).expect("send frame");
    }

    pub fn send(&mut self, message: &Value) {
        self.write_frame(0x1, message.to_string().as_bytes());
    }

    pub fn next(&mut self) -> Option<Frame> {
        loop {
            let head = self.take(2)?;
            assert_eq!(head[1] & 0x80, 0, "server frames are unmasked");
            let length = match head[1] & 0x7f {
                126 => usize::from(u16::from_be_bytes(self.take(2)?.try_into().unwrap())),
                127 => {
                    usize::try_from(u64::from_be_bytes(self.take(8)?.try_into().unwrap())).unwrap()
                }
                length => usize::from(length),
            };
            let payload = self.take(length)?;
            match head[0] & 0x0f {
                0x1 => {
                    return Some(Frame::Text(
                        serde_json::from_slice(&payload).expect("JSON text frame"),
                    ))
                }
                0x8 => {
                    let code = payload
                        .get(..2)
                        .map_or(1005, |code| u16::from_be_bytes([code[0], code[1]]));
                    return Some(Frame::Close(code));
                }
                0x9 => self.write_frame(0xA, &payload),
                0xA => {}
                opcode => panic!("unexpected opcode {opcode}"),
            }
        }
    }

    pub fn rest(&mut self) -> Vec<Frame> {
        std::iter::from_fn(|| self.next()).collect()
    }
}
