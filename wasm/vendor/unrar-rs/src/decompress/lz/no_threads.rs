//! Stands in for `pool-core` in the browser, which has no threads, so that the
//! parallel decoder compiles away.

pub(super) struct Scope<'scope>(std::marker::PhantomData<&'scope ()>);

pub(super) fn threads() -> usize {
    1
}

pub(super) fn scope<'scope, R>(_: impl FnOnce(&Scope<'scope>) -> R) -> R {
    unreachable!("a scope needs threads")
}

impl<'scope> Scope<'scope> {
    pub(super) fn spawn(&self, _: impl FnOnce(&Scope<'scope>) + Send + 'scope) {
        unreachable!("a scope needs threads")
    }
}
