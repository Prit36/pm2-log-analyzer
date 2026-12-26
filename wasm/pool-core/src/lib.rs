//! Threads for parallel work that may contain more parallel work.
//!
//! A thread that waits for jobs runs those itself as far as nobody else has started them, but no
//! others, so its stack stays shallow and it never waits longer than it has to. While it has
//! nothing to run, another thread takes its place, so every core stays in use.
//!
//! Wasm has no threads: there, the same calls do one thing after the other.

#[cfg(not(target_family = "wasm"))]
mod threads;
#[cfg(not(target_family = "wasm"))]
pub use threads::*;

#[cfg(target_family = "wasm")]
mod alone;
#[cfg(target_family = "wasm")]
pub use alone::*;
