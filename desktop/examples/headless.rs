//! The app without its window, for `tests/contract/desktop.mjs`: takes the messages of the page as
//! lines of JSON, and prints the answers the same way.

use std::sync::{Arc, Condvar, Mutex};

use app_lib::App;

/// Written by the tests, not by the page: the next import stops at its first progress until it
/// was cancelled. Without this it could be done before the page has asked for that.
const HOLD: &str = "hold";

fn main() {
    let held = Arc::new((Mutex::new(false), Condvar::new()));
    let gate = held.clone();
    let app = App::new(move |message| {
        println!("{message}");
        if message.contains("native-progress") {
            let (is_held, released) = &*gate;
            let _open = released.wait_while(is_held.lock().unwrap(), |held| *held);
        }
    });
    for line in std::io::stdin().lines().map(Result::unwrap) {
        let (is_held, released) = &*held;
        if line == HOLD {
            *is_held.lock().unwrap() = true;
            continue;
        }
        let is_cancel = line.contains("cancel_import");
        let request = json_core::parse(&line).expect("a message of the page");
        let app = app.clone();
        let command = std::thread::spawn(move || app.run(request));
        if is_cancel {
            command.join().unwrap();
            *is_held.lock().unwrap() = false;
            released.notify_all();
        }
    }
}
