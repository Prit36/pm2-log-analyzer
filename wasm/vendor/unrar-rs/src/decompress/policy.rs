//! Scoped decoder policy. Never changes process environment or hash workers.
use std::cell::Cell;
use std::marker::PhantomData;
use std::rc::Rc;

/// How an archive decodes compressed members.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum DecodeMode {
    /// Use the decoder's normal parallel selection and environment overrides.
    #[default]
    Auto,
    /// Decode on the calling thread, including solid dictionary continuation.
    /// Hashing retains its independent execution policy.
    Serial,
}

thread_local! {
    static MODE: Cell<DecodeMode> = const { Cell::new(DecodeMode::Auto) };
}

#[cfg(not(target_family = "wasm"))]
pub(crate) fn serial() -> bool {
    MODE.get() == DecodeMode::Serial
}

pub(crate) struct Scope {
    previous: DecodeMode,
    // The policy must be restored on the same thread, even during unwinding.
    _thread: PhantomData<Rc<()>>,
}

impl DecodeMode {
    pub(crate) fn enter(self) -> Scope {
        // Reentrant callbacks may consume an independent archive with its own policy.
        let previous = MODE.replace(self);
        Scope {
            previous,
            _thread: PhantomData,
        }
    }
}

impl Drop for Scope {
    fn drop(&mut self) {
        MODE.set(self.previous);
    }
}
