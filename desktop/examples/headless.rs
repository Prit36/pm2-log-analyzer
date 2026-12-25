//! The app without its window, for `tests/contract/desktop.mjs`: takes the messages of the page as
//! lines of JSON, and prints the answers the same way.

use app_lib::App;

fn main() {
    let app = App::new(|message| println!("{message}"));
    for line in std::io::stdin().lines() {
        let request = json_core::parse(&line.unwrap()).expect("a message of the page");
        let app = app.clone();
        std::thread::spawn(move || app.run(request));
    }
}
