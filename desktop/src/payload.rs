//! Loopback payload delivery for large result JSON.
//!
//! Command replies are JSON strings that the window's thread copies and delivers,
//! which suits small messages only. Commands return a small [`PayloadRef`]
//! instead of a multi-megabyte result; the webview fetches the bytes from here.
//!
//! The listener is bound to an ephemeral 127.0.0.1 port, which every local process and
//! every website can reach. Requests must carry the per-process random path token, and
//! only the app's own origin may read responses.

use std::collections::VecDeque;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use json_core::to_json;

use crate::shell::ORIGIN;

/// How many of the most recent payloads stay fetchable. Extra headroom lets the
/// webview retry or re-read a payload, while bounding retained memory.
const KEEP_PAYLOADS: usize = 4;
const MAX_REQUEST_BYTES: usize = 2048;
const IO_TIMEOUT: Duration = Duration::from_secs(10);

/// Where the page fetches a result from: `NativePayload` in `src/services/nativeBridge.ts`.
pub struct PayloadRef {
    url: String,
}

to_json!(PayloadRef { url });

/// Started when the app starts, or by the first payload of a program without a window.
static SERVER: OnceLock<Arc<PayloadServer>> = OnceLock::new();

pub fn start() -> &'static PayloadServer {
    SERVER.get_or_init(PayloadServer::start)
}

/// Keep a result until the page fetched it.
pub fn publish(json: String) -> PayloadRef {
    start().publish(json.into_bytes())
}

pub struct PayloadServer {
    /// `http://127.0.0.1:<port>`
    host: String,
    /// `/p/<token>/`, which every request path starts with.
    prefix: String,
    payloads: Mutex<VecDeque<(u64, Arc<Vec<u8>>)>>,
    next: AtomicU64,
}

impl PayloadServer {
    /// Bind the loopback listener and start serving in the background.
    fn start() -> Arc<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind payload listener");
        let port = listener
            .local_addr()
            .expect("payload listener address")
            .port();
        let server = Arc::new(Self {
            host: format!("http://127.0.0.1:{port}"),
            prefix: format!("/p/{}/", random_token()),
            payloads: Mutex::new(VecDeque::new()),
            next: AtomicU64::new(1),
        });
        let serving = Arc::clone(&server);
        std::thread::Builder::new()
            .name("payload-server".into())
            .spawn(move || serving.accept_loop(&listener))
            .expect("spawn payload server");
        server
    }

    fn publish(&self, bytes: Vec<u8>) -> PayloadRef {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let url = format!("{}{}{id}", self.host, self.prefix);
        let mut payloads = self.payloads.lock().unwrap();
        payloads.push_back((id, Arc::new(bytes)));
        while payloads.len() > KEEP_PAYLOADS {
            payloads.pop_front();
        }
        PayloadRef { url }
    }

    /// Each connection carries one request and gets its own thread, so an idle one
    /// (a browser preconnect, a port scan) never holds up the next payload.
    fn accept_loop(self: Arc<Self>, listener: &TcpListener) {
        for mut stream in listener.incoming().flatten() {
            let server = Arc::clone(&self);
            let _ = std::thread::Builder::new()
                .name("payload-request".into())
                .spawn(move || server.serve(&mut stream));
        }
    }

    fn serve(&self, stream: &mut TcpStream) -> std::io::Result<()> {
        stream.set_read_timeout(Some(IO_TIMEOUT))?;
        stream.set_write_timeout(Some(IO_TIMEOUT))?;
        let mut request = [0u8; MAX_REQUEST_BYTES];
        let mut filled = 0;
        while filled < request.len() {
            let read = stream.read(&mut request[filled..])?;
            if read == 0 {
                break;
            }
            filled += read;
            if request[..filled]
                .windows(4)
                .any(|window| window == b"\r\n\r\n")
            {
                break;
            }
        }
        let head = String::from_utf8_lossy(&request[..filled]);
        let path = head.split_whitespace().nth(1).unwrap_or("");
        match self.payload(path) {
            Some(bytes) => write_response(stream, "200 OK", "application/json", &bytes),
            None => write_response(stream, "404 Not Found", "text/plain", b"not found"),
        }
    }

    /// The payload at `path`, if it carries this process's token.
    fn payload(&self, path: &str) -> Option<Arc<Vec<u8>>> {
        let id = path.strip_prefix(&self.prefix)?.parse::<u64>().ok()?;
        let payloads = self.payloads.lock().unwrap();
        let (_, bytes) = payloads.iter().find(|(stored, _)| *stored == id)?;
        Some(Arc::clone(bytes))
    }
}

/// One HTTP response, then close: `Connection: close` lets Chromium size the
/// body off `Content-Length` without chunking.
fn write_response(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    body: &[u8],
) -> std::io::Result<()> {
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\n\
         Access-Control-Allow-Origin: {ORIGIN}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes())?;
    stream.write_all(body)?;
    stream.flush()
}

/// A per-process token so another local process cannot guess the payload path.
fn random_token() -> String {
    use std::hash::{BuildHasher, Hasher};
    let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0);
    hasher.write_u128((now << 32) ^ u128::from(std::process::id()));
    format!("{:016x}", hasher.finish())
}
