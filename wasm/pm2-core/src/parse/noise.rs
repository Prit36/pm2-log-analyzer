//! Socket.IO / socket connection noise detection: the chat and tracking lines that mean
//! nothing for HTTP analysis. `body` is the line after its timestamp and leading space.

/// Keyword shapes: `New Connection {`, `disconnected {`, `join {`, `leave {`,
/// `Token parts: [`, `method: 'join'`, `address: '::ffff:`, `id: '…`.
pub(super) fn is_word_noise(body: &[u8]) -> bool {
    let word_len = body
        .iter()
        .take_while(|&&byte| byte.is_ascii_alphanumeric())
        .count();
    let word = &body[..word_len];
    let after = &body[word_len..];
    match word {
        b"New" | b"disconnected" | b"join" | b"leave" => {
            let after_trimmed = skip_spaces_and_tabs(after);
            after_trimmed.starts_with(b"Connection {") || after_trimmed.starts_with(b"{")
        }
        b"Token" => after.starts_with(b" parts: ["),
        b"method" => after.starts_with(b": 'join'") || after.starts_with(b": 'disconnect'"),
        b"address" => after.starts_with(b": '::ffff:"),
        b"id" => after.starts_with(b": '") && body.len() <= 64,
        _ => false,
    }
}

/// Frame shapes: bare `{`/`}`/`[`/`]` (optionally with trailing comma/space),
/// `{ 'socketId': … }` maps, and `] { …` / `] Length: N` leave-frame tails.
pub(super) fn is_frame_noise(body: &[u8]) -> bool {
    let bare = body[1..]
        .iter()
        .all(|&byte| byte == b' ' || byte == b'\t' || byte == b',');
    match body.first() {
        Some(b'{') => bare || body.starts_with(b"{ '"),
        Some(b'[') | Some(b'}') => bare,
        Some(b']') => body.starts_with(b"] {") || body.starts_with(b"] Length:") || bare,
        _ => false,
    }
}

fn skip_spaces_and_tabs(bytes: &[u8]) -> &[u8] {
    let mut start = 0;
    while start < bytes.len() && (bytes[start] == b' ' || bytes[start] == b'\t') {
        start += 1;
    }
    &bytes[start..]
}
