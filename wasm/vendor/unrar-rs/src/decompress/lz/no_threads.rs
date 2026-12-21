//! Stands in for `rayon` in the browser, which has no threads: a pool that
//! cannot exist, so the parallel decoder compiles away.

pub(super) enum ThreadPool {}

pub(super) struct Scope<'scope>(std::marker::PhantomData<&'scope ()>);

impl ThreadPool {
    pub(super) fn current_num_threads(&self) -> usize {
        match *self {}
    }

    pub(super) fn in_place_scope<'scope, R>(&self, _: impl FnOnce(&Scope<'scope>) -> R) -> R {
        match *self {}
    }
}

impl<'scope> Scope<'scope> {
    pub(super) fn spawn(&self, _: impl FnOnce(&Scope<'scope>) + Send + 'scope) {
        unreachable!("a scope needs a thread pool")
    }
}
