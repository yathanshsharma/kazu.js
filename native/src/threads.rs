//! The add-on's own threads: a few helpers that wait for work between calls.
//!
//! How a job runs:
//! 1. JavaScript's thread (the "caller") cuts the work into numbered parts and
//!    puts the job on a notice board.
//! 2. It wakes as many helpers as the job wants, and starts on the parts itself.
//! 3. Everyone takes the next part nobody has taken, until none are left.
//! 4. The caller takes the job off the board, waits for helpers that are still
//!    busy, and returns to JavaScript.
//!
//! So nobody waits for a helper that is slow to wake up: the others simply do
//! its share. It also means a slower core takes fewer parts. Which thread
//! computes a part never changes its result.
//!
//! The helpers read and write JavaScript's arrays directly. That is safe because
//! JavaScript itself stands still until the call returns.
//!
//! Rust notes for this file:
//! - `Mutex<T>` is a T behind a lock. `lock()` waits for the lock and gives
//!   access; the lock opens again when that access goes out of scope, or on `drop`.
//! - `Condvar` lets a thread sleep until another one calls `notify`. Waiting
//!   opens the lock, and waking up closes it again.
//! - `Atomic...` numbers can be used by several threads without a lock.
//!   `Acquire` and `Release` make sure that a thread that sees the new number
//!   also sees everything written before it.
//! - `Arc<T>` is a shared T that is freed when its last user is gone.

use std::ops::Range;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// No machine needs more, and it keeps a wrong number from starting thousands.
const MAX_HELPERS: usize = 255;

/// After a job, a helper keeps looking for the next one for this long before it
/// sleeps, because waking a sleeping thread takes tens of microseconds. The
/// same as SPIN_MS in src/threads/protocol.js.
const LOOK_FOR: Duration = Duration::from_micros(100);

/// The work of one job, as ranges of positions that threads take one by one.
pub struct Parts {
	next: AtomicUsize, // the first position nobody has taken
	part: usize,       // positions per part
	total: usize,
}

impl Parts {
	/// Cuts `total` positions into parts for `threads` threads, about eight each,
	/// so that all finish at nearly the same time. Every part starts at a
	/// multiple of `unit`.
	pub fn new(total: usize, unit: usize, threads: usize) -> Parts {
		let part = if threads <= 1 {
			total
		} else {
			total.div_ceil(threads.saturating_mul(8))
		};
		Parts {
			next: AtomicUsize::new(0),
			part: part.max(1).next_multiple_of(unit),
			total,
		}
	}

	fn count(&self) -> usize {
		self.total.div_ceil(self.part)
	}

	/// The next part, or None when all are taken.
	pub fn take(&self) -> Option<Range<usize>> {
		// Checked first so that `next` can't grow without end.
		if self.next.load(Ordering::Relaxed) >= self.total {
			return None;
		}
		// Reads `next` and adds to it in one go, so no two threads get the same part.
		let start = self.next.fetch_add(self.part, Ordering::Relaxed);
		if start < self.total {
			Some(start..self.total.min(start + self.part))
		} else {
			None
		}
	}
}

/// What every thread runs for a job: a function that takes parts until none are
/// left. `dyn Fn` means "some function", and `Sync` that threads may share it.
type Work<'a> = dyn Fn(&Parts) + Sync + 'a;

/// A job on the notice board.
#[derive(Clone, Copy)]
struct Job {
	work: &'static Work<'static>,
	parts: &'static Parts,
}

/// The notice board. Only used with the lock closed.
struct Board {
	job: Option<Job>,
	number: u64,   // goes up by one with every job
	places: usize, // how many more helpers may join this job
	asleep: usize, // how many helpers are sleeping
	stop: bool,    // tells the helpers to end
}

/// What the caller and the helpers share.
struct Shared {
	board: Mutex<Board>,
	new_job: Condvar,  // helpers sleep here
	all_done: Condvar, // the caller sleeps here
	/// A copy of `Board::number`, for looking without the lock.
	latest: AtomicU64,
	/// Helpers working on the job. Only changed with the lock closed, but the
	/// caller looks at it without.
	working: AtomicUsize,
}

impl Shared {
	/// Closes the lock. (A lock is "poisoned" if a thread crashed while holding
	/// it. That can't happen here, because a crash ends the whole program.)
	fn lock(&self) -> MutexGuard<'_, Board> {
		self.board.lock().unwrap_or_else(PoisonError::into_inner)
	}
}

/// Looks at `ready` over and over for up to LOOK_FOR. True once it says yes.
/// (Letting other programs go first with `yield_now` in here was measured too:
/// on a busy machine it made calls several times slower.)
fn look_for(ready: impl Fn() -> bool) -> bool {
	let start = Instant::now();
	loop {
		for _ in 0..64 {
			if ready() {
				return true;
			}
			std::hint::spin_loop(); // tells the CPU that this is a waiting loop
		}
		if start.elapsed() > LOOK_FOR {
			return false;
		}
	}
}

/// The life of a helper thread.
fn help(shared: &Shared) {
	let mut seen = 0; // the number of the last job this helper looked at
	loop {
		let mut board = shared.lock();
		let job = loop {
			if board.stop {
				return;
			}
			if board.number != seen {
				seen = board.number;
				if let (Some(job), true) = (board.job, board.places > 0) {
					board.places -= 1;
					shared.working.fetch_add(1, Ordering::Relaxed);
					break job;
				}
			}
			board.asleep += 1;
			board = shared.new_job.wait(board).unwrap_or_else(PoisonError::into_inner);
			board.asleep -= 1;
		};
		drop(board); // opens the lock

		(job.work)(job.parts);

		// From here on this helper no longer touches the job.
		let board = shared.lock();
		if shared.working.fetch_sub(1, Ordering::Release) == 1 {
			shared.all_done.notify_one();
		}
		drop(board);
		look_for(|| shared.latest.load(Ordering::Acquire) != seen);
	}
}

/// The helper threads.
struct Pool {
	shared: Arc<Shared>,
	helpers: Vec<JoinHandle<()>>,
}

impl Pool {
	fn new() -> Pool {
		let board = Board {
			job: None,
			number: 0,
			places: 0,
			asleep: 0,
			stop: false,
		};
		let shared = Shared {
			board: Mutex::new(board),
			new_job: Condvar::new(),
			all_done: Condvar::new(),
			latest: AtomicU64::new(0),
			working: AtomicUsize::new(0),
		};
		Pool {
			shared: Arc::new(shared),
			helpers: Vec::new(),
		}
	}

	/// Starts threads until there are `wanted` helpers. If the system refuses
	/// one, there are fewer, and the caller does more of the work.
	fn grow(&mut self, wanted: usize) {
		while self.helpers.len() < wanted {
			let shared = Arc::clone(&self.shared); // another reference to the same Shared
			let thread = std::thread::Builder::new().name("kazu".into());
			match thread.spawn(move || help(&shared)) {
				Ok(helper) => self.helpers.push(helper),
				Err(_) => return,
			}
		}
	}

	fn run(&self, wanted: usize, parts: &Parts, work: &Work) {
		let shared = &*self.shared;
		// The board needs references that are valid for ever ('static), and these
		// are only valid until this function returns. Safety: this function takes
		// the job off the board, and waits until no helper is working on it,
		// before it returns. So no helper can use them any later.
		let job = unsafe {
			Job {
				work: core::mem::transmute::<&Work<'_>, &'static Work<'static>>(work),
				parts: core::mem::transmute::<&Parts, &'static Parts>(parts),
			}
		};
		let mut board = shared.lock();
		board.job = Some(job);
		board.number += 1;
		board.places = wanted;
		shared.latest.store(board.number, Ordering::Release);
		// Helpers that aren't asleep find the job by themselves.
		let awake = self.helpers.len() - board.asleep;
		let to_wake = wanted.saturating_sub(awake).min(board.asleep);
		drop(board);
		for _ in 0..to_wake {
			shared.new_job.notify_one();
		}

		work(parts);

		shared.lock().job = None; // nobody can join any more
		let done = || shared.working.load(Ordering::Acquire) == 0;
		if !look_for(done) {
			let mut board = shared.lock();
			while !done() {
				board = shared.all_done.wait(board).unwrap_or_else(PoisonError::into_inner);
			}
		}
	}
}

/// The one pool, made when first needed. The lock lets one call use it at a time.
static POOL: Mutex<Option<Pool>> = Mutex::new(None);

/// Runs `work` on up to `threads` threads, this one included, and returns when
/// every part is done. Its own result is how many threads were asked to work: a
/// short job has fewer parts than `threads`.
pub fn run(threads: usize, parts: &Parts, work: &Work) -> usize {
	let helpers = threads.min(parts.count()).saturating_sub(1).min(MAX_HELPERS);
	if helpers == 0 {
		work(parts);
		return 1;
	}
	let mut pool = POOL.lock().unwrap_or_else(PoisonError::into_inner);
	let pool = pool.get_or_insert_with(Pool::new);
	pool.grow(helpers);
	let helpers = helpers.min(pool.helpers.len());
	pool.run(helpers, parts, work);
	helpers + 1
}

/// Ends all helper threads and waits until they are gone. The next job that
/// wants helpers starts new ones.
pub fn stop() {
	let pool = POOL.lock().unwrap_or_else(PoisonError::into_inner).take();
	if let Some(pool) = pool {
		pool.shared.lock().stop = true;
		pool.shared.new_job.notify_all();
		for helper in pool.helpers {
			let _ = helper.join(); // `let _ =` ignores the result
		}
	}
}

/// A raw address that may be handed to other threads. Rust normally forbids
/// that, because it can't check that they don't write to the same place. Here
/// every part writes only to its own positions.
#[derive(Clone, Copy)]
pub struct SharedAddress(*mut f64);
unsafe impl Send for SharedAddress {}
unsafe impl Sync for SharedAddress {}

impl SharedAddress {
	pub fn new(address: *mut f64) -> SharedAddress {
		SharedAddress(address)
	}
	pub fn get(&self) -> *mut f64 {
		self.0
	}
}

// Run with `cargo test` in native/.
#[cfg(test)]
mod tests {
	use super::*;

	/// Runs a job that counts how often each position is handed out.
	fn check(threads: usize, total: usize, unit: usize) {
		let counts: Vec<AtomicUsize> = (0..total).map(|_| AtomicUsize::new(0)).collect();
		let parts = Parts::new(total, unit, threads);
		run(threads, &parts, &|parts| {
			while let Some(range) = parts.take() {
				assert_eq!(range.start % unit, 0);
				for i in range {
					counts[i].fetch_add(1, Ordering::Relaxed);
				}
			}
		});
		// Everything must be finished when run() returns, each position once.
		assert!(counts.iter().all(|count| count.load(Ordering::Relaxed) == 1));
	}

	#[test]
	fn every_position_is_done_exactly_once() {
		for round in 0..3000 {
			check(1 + round % 9, (round * 37) % 5000, [1, 4, 256][round % 3]);
			if round % 500 == 0 {
				stop(); // and the next job starts new helpers
			}
			if round % 100 == 0 {
				std::thread::sleep(Duration::from_micros(300)); // lets the helpers fall asleep
			}
		}
		stop();
		stop(); // stopping twice is fine
	}

	#[test]
	fn callers_on_several_threads_take_turns() {
		std::thread::scope(|scope| {
			for caller in 0..4 {
				scope.spawn(move || {
					for round in 0..500 {
						check(2 + caller, 100 + round, 1);
					}
					stop(); // while others may be running
				});
			}
		});
	}
}
