//! The calls that code for both the desktop and Wasm uses.

pub fn threads() -> usize {
    1
}

pub fn join<A, B: Send>(first: impl FnOnce() -> A, second: impl FnOnce() -> B + Send) -> (A, B) {
    (first(), second())
}

pub fn map<I, R: Send>(items: I, each: impl Fn(I::Item) -> R + Sync) -> Vec<R>
where
    I: IntoIterator<IntoIter: ExactSizeIterator + Send>,
{
    items.into_iter().map(each).collect()
}
