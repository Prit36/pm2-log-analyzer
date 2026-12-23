//! Threads for parallel work that may contain more parallel work.
//!
//! A thread that waits for jobs runs those itself as far as nobody else has started them, but no
//! others, so its stack stays shallow and it never waits longer than it has to. While it has
//! nothing to run, another thread takes its place, so every core stays in use.

use std::cell::Cell;
use std::collections::VecDeque;
use std::marker::PhantomData;
use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed};
use std::sync::{Condvar, LazyLock, Mutex, MutexGuard};

/// Address space, not memory: some decoders keep large tables on the stack.
const STACK: usize = 16 << 20;
/// Threads that may exist per core, as those that wait need a substitute.
const SPARE: usize = 4;

struct Job {
    /// The [`Scope`] that waits for it.
    owner: *const (),
    work: Box<dyn FnOnce() + Send>,
}

// SAFETY: `owner` is only compared.
unsafe impl Send for Job {}

#[derive(Default)]
struct State {
    /// In the order they came: outer work before the parts of what already runs.
    jobs: VecDeque<Job>,
    /// Threads that run a job, or are on their way to one.
    busy: usize,
    /// Of those, the ones on their way.
    coming: usize,
    /// Threads without a job, and those of them that were told to look for one.
    parked: usize,
    woken: usize,
    /// Threads in the middle of a job that gave up their core, and those that got it back.
    yielded: usize,
    recalled: usize,
    threads: usize,
}

struct Pool {
    /// How many threads may be busy.
    limit: usize,
    state: Mutex<State>,
    parked: Condvar,
    yielded: Condvar,
}

static POOL: LazyLock<Pool> = LazyLock::new(|| Pool {
    limit: std::thread::available_parallelism().map_or(4, |count| count.get()),
    state: Mutex::default(),
    parked: Condvar::new(),
    yielded: Condvar::new(),
});

thread_local! {
    /// Whether this thread is one of the busy ones.
    static COUNTED: Cell<bool> = const { Cell::new(false) };
}

impl Pool {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap()
    }

    /// Finds something to do for a core that may be free: jobs that were begun come first.
    fn wake(&'static self, state: &mut State) {
        if state.busy >= self.limit {
            return;
        }
        if state.yielded > 0 {
            state.yielded -= 1;
            state.recalled += 1;
            state.busy += 1;
            self.yielded.notify_one();
            return;
        }
        if state.coming >= state.jobs.len() {
            return;
        }
        if state.parked > 0 {
            state.parked -= 1;
            state.woken += 1;
            self.parked.notify_one();
        } else {
            // Without another thread, those that wait for the job run it.
            let builder = std::thread::Builder::new()
                .name(format!("log-analyzer-{}", state.threads))
                .stack_size(STACK);
            if state.threads == self.limit * SPARE || builder.spawn(|| self.work()).is_err() {
                return;
            }
            state.threads += 1;
        }
        state.busy += 1;
        state.coming += 1;
    }

    fn work(&'static self) {
        COUNTED.set(true);
        let mut state = self.lock();
        loop {
            state.coming -= 1;
            while state.busy <= self.limit
                && state.yielded == 0
                && let Some(job) = state.jobs.pop_front()
            {
                drop(state);
                (job.work)();
                state = self.lock();
            }
            state.busy -= 1;
            self.wake(&mut state);
            state.parked += 1;
            while state.woken == 0 {
                state = self.parked.wait(state).unwrap();
            }
            state.woken -= 1;
        }
    }

    /// Lets another thread use the core until [`Self::resume`].
    fn pause(&'static self, state: &mut State) {
        if COUNTED.get() {
            state.busy -= 1;
            self.wake(state);
        }
    }

    fn resume(&self, state: &mut State) {
        if COUNTED.get() {
            state.busy += 1;
        }
    }
}

/// How many jobs can run at once.
pub fn threads() -> usize {
    POOL.limit
}

/// Whether more threads are busy than there are cores, as some came from outside the pool.
pub fn is_crowded() -> bool {
    POOL.lock().busy > POOL.limit
}

/// Leaves the core to another thread for a while if there are not enough of them. Long jobs call
/// this now and then, at a point where nobody waits for them.
pub fn make_room() {
    let mut state = POOL.lock();
    if state.busy > POOL.limit && COUNTED.get() {
        state.busy -= 1;
        state.yielded += 1;
        while state.recalled == 0 {
            state = POOL.yielded.wait(state).unwrap();
        }
        state.recalled -= 1;
    }
}

/// Runs something that waits for another thread rather than using a core.
pub fn block<R>(wait: impl FnOnce() -> R) -> R {
    POOL.pause(&mut POOL.lock());
    let result = wait();
    POOL.resume(&mut POOL.lock());
    result
}

/// Jobs that may borrow whatever outlives `'s`.
pub struct Scope<'s> {
    /// How many jobs are not finished. Only changes under the pool's lock.
    left: AtomicUsize,
    panicked: AtomicBool,
    /// Something happened that the scope's thread may wait for.
    changed: Condvar,
    borrows: PhantomData<fn(&'s ()) -> &'s ()>,
}

/// Calls `body` with a scope to start jobs in, and returns once all of them are finished.
pub fn scope<'s, R>(body: impl FnOnce(&Scope<'s>) -> R) -> R {
    let scope = Scope {
        left: AtomicUsize::new(0),
        panicked: AtomicBool::new(false),
        changed: Condvar::new(),
        borrows: PhantomData,
    };
    let is_outside = !COUNTED.replace(true);
    if is_outside {
        POOL.resume(&mut POOL.lock());
    }
    let result = catch_unwind(AssertUnwindSafe(|| body(&scope)));
    scope.help_until(|| scope.left.load(Relaxed) == 0);
    if is_outside {
        POOL.pause(&mut POOL.lock());
        COUNTED.set(false);
    }
    match result {
        Ok(_) if scope.panicked.into_inner() => panic!("a job of the scope panicked"),
        Ok(result) => result,
        Err(panic) => resume_unwind(panic),
    }
}

impl<'s> Scope<'s> {
    pub fn spawn(&self, job: impl FnOnce(&Scope<'s>) + Send + 's) {
        struct Shared<'s>(*const Scope<'s>);
        // SAFETY: a scope may be used from any thread.
        unsafe impl Send for Shared<'_> {}

        let shared = Shared(self);
        let work: Box<dyn FnOnce() + Send + 's> = Box::new(move || {
            let shared = shared;
            // SAFETY: the scope stays until it has seen `left` reach zero under the lock.
            let scope = unsafe { &*shared.0 };
            if catch_unwind(AssertUnwindSafe(|| job(scope))).is_err() {
                scope.panicked.store(true, Relaxed);
            }
            let _state = POOL.lock();
            scope.left.fetch_sub(1, Relaxed);
            scope.changed.notify_all();
        });
        // SAFETY: only the lifetime changes, and `scope` does not return before the job is done.
        let work = unsafe {
            std::mem::transmute::<Box<dyn FnOnce() + Send + 's>, Box<dyn FnOnce() + Send>>(work)
        };
        let owner = (&raw const *self).cast();
        let mut state = POOL.lock();
        self.left.fetch_add(1, Relaxed);
        state.jobs.push_back(Job { owner, work });
        POOL.wake(&mut state);
    }

    /// Runs this scope's own jobs until `is_done`, which is asked again after each of them.
    pub fn help_until(&self, is_done: impl Fn() -> bool) {
        let owner = (&raw const *self).cast();
        let mut state = POOL.lock();
        while !is_done() {
            if let Some(at) = state.jobs.iter().position(|job| job.owner == owner) {
                let job = state.jobs.remove(at).expect("a job is there");
                drop(state);
                (job.work)();
                state = POOL.lock();
            } else {
                POOL.pause(&mut state);
                state = self.changed.wait(state).unwrap();
                POOL.resume(&mut state);
            }
        }
    }
}

/// Runs both at once.
pub fn join<A, B: Send>(first: impl FnOnce() -> A, second: impl FnOnce() -> B + Send) -> (A, B) {
    let mut other = None;
    let result = scope(|scope| {
        scope.spawn(|_| other = Some(second()));
        first()
    });
    (result, other.expect("the job is finished"))
}

/// Calls `each` on many threads with items that are handed out in order. The results have the
/// order of the items.
pub fn map<I, R: Send>(items: I, each: impl Fn(I::Item) -> R + Sync) -> Vec<R>
where
    I: IntoIterator<IntoIter: ExactSizeIterator + Send>,
{
    struct Results<R>(*mut R);
    // SAFETY: every result is written once, by one thread.
    unsafe impl<R: Send> Sync for Results<R> {}
    impl<R> Results<R> {
        fn place(&self, index: usize) -> *mut R {
            self.0.wrapping_add(index)
        }
    }

    let items = items.into_iter();
    let count = items.len();
    if count < 2 {
        return items.map(each).collect();
    }
    let items = Mutex::new(items.enumerate());
    let mut results: Vec<R> = Vec::with_capacity(count);
    // Results may be large, so each goes to its place at once.
    let places = Results(results.as_mut_ptr());
    let finished = AtomicUsize::new(0);
    let work = || {
        loop {
            make_room();
            let next = items.lock().unwrap().next();
            let Some((index, item)) = next else { break };
            assert!(index < count);
            // SAFETY: there is room for `count` results.
            unsafe { places.place(index).write(each(item)) };
            finished.fetch_add(1, Relaxed);
        }
    };
    scope(|scope| {
        for _ in 1..count.min(threads()) {
            scope.spawn(|_| work());
        }
        work();
    });
    assert!(finished.into_inner() == count);
    // SAFETY: all of them were written.
    unsafe { results.set_len(count) };
    results
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::sync_channel;

    #[test]
    fn nests_blocks_and_panics() {
        // Many times, to meet different interleavings, and on more threads than there are cores.
        let check = |round: usize| {
            let sums = map(0..20, |outer: usize| {
                let (inner, other) = join(
                    || map(vec![outer; 30], |item| item + round),
                    || block(|| outer),
                );
                inner.iter().sum::<usize>() + other
            });
            let expected = |outer| 30 * (outer + round) + outer;
            assert!(sums.into_iter().eq((0..20).map(expected)));
        };
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| (0..200).for_each(check));
            }
        });

        // More jobs than cores that wait for each other in a row.
        let count = threads() * 2;
        let (senders, receivers): (Vec<_>, Vec<_>) = (0..=count).map(|_| sync_channel(1)).unzip();
        senders[0].send(1).unwrap();
        scope(|scope| {
            for (from, to) in receivers.iter().zip(&senders[1..]).rev() {
                let from = AssertSync(from);
                scope.spawn(move |_| {
                    let from = from;
                    to.send(block(|| from.0.recv()).unwrap() + 1).unwrap();
                });
            }
        });
        assert!(receivers[count].recv() == Ok(count + 1));

        let failed = catch_unwind(|| map(0..9, |item| assert!(item != 5)));
        assert!(failed.is_err());
        assert!(map(0..9, |item| item).len() == 9);
    }

    struct AssertSync<'a, T>(&'a T);
    // SAFETY: each receiver is used by one job.
    unsafe impl<T> Send for AssertSync<'_, T> {}
}
