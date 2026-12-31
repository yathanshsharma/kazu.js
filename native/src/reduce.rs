//! One reduction pass: sum, amin and amax over whole arrays (mean is a sum).
//!
//! The rules come from src/plan.js. The array is cut into blocks of BLOCK
//! elements; inside a block, even and odd positions are added up separately
//! ("two lanes"), with Neumaier's compensation. JavaScript then combines the
//! blocks in order. Every engine does this the same way, so every engine gets
//! the same sum to the last bit.
//!
//! The blocks don't depend on each other. This file therefore works through
//! four blocks side by side: one Quad holds the two lanes of blocks 0 and 1,
//! and another those of blocks 2 and 3. Each block still gets exactly the
//! additions it would get alone.

use crate::program::{share, unshare, Program, Workspace, CHUNK};
use crate::simd::*;
use crate::threads::{self, Parts, SharedAddress};

pub const BLOCK: usize = 4096; // must match BLOCK in src/plan.js
pub const SLOTS: usize = 4; // numbers written per block and reduction, as in src/plan.js
const SIDE_BY_SIDE: usize = 4;

#[derive(Clone, Copy, PartialEq)]
pub enum Kind {
	Sum,
	Min,
	Max,
}

impl Kind {
	/// Must match KINDS in src/native/program.js.
	pub fn from_number(number: i32) -> Option<Kind> {
		match number {
			0 => Some(Kind::Sum),
			1 => Some(Kind::Min),
			2 => Some(Kind::Max),
			_ => None,
		}
	}

	/// The value that changes nothing: adding -0, or comparing with an infinity.
	/// (`const fn` can also run while the add-on is being compiled.)
	const fn identity(self) -> f64 {
		match self {
			Kind::Sum => -0.0,
			Kind::Min => f64::INFINITY,
			Kind::Max => f64::NEG_INFINITY,
		}
	}
}

// A whole chunk of each kind's identity value, for blocks that don't exist.
// `static` data is part of the add-on's file, so using it costs no time.
static SUM_NOTHING: [f64; CHUNK] = [Kind::Sum.identity(); CHUNK];
static MIN_NOTHING: [f64; CHUNK] = [Kind::Min.identity(); CHUNK];
static MAX_NOTHING: [f64; CHUNK] = [Kind::Max.identity(); CHUNK];

/// One reduction: what to do, and the register that holds its argument.
pub struct Reduction {
	pub kind: Kind,
	pub register: usize,
}

/// Running totals for four blocks, two lanes each. `total` is the sum so far,
/// or the smallest or largest value; `lost` is what rounding has dropped from a sum.
#[derive(Clone, Copy)]
struct Totals {
	total: [Quad; 2],
	lost: [Quad; 2],
}

/// Adds `len` elements of each of the four blocks to the totals.
#[inline(always)]
unsafe fn add_chunk(kind: Kind, totals: &mut Totals, values: &[*const f64; SIDE_BY_SIDE], len: usize) {
	// Copies of the totals, so the CPU can keep them in registers during the loop.
	let mut total = totals.total;
	let mut lost = totals.lost;
	for i in (0..len).step_by(2) {
		for pair in 0..2 {
			let x = load_pairs(values[2 * pair].add(i), values[2 * pair + 1].add(i));
			let old = total[pair];
			match kind {
				Kind::Sum => {
					let sum = old + x;
					// Neumaier: (larger - sum) + smaller is exactly what was lost
					let old_is_larger = old.abs().ge(x.abs());
					// Swaps x and old where old is larger. `^` is exclusive or, and
					// x ^ (x ^ old) is old. This is quicker than two selects.
					let swap = (x ^ old) & old_is_larger;
					let larger = x ^ swap;
					let smaller = old ^ swap;
					lost[pair] = lost[pair] + ((larger - sum) + smaller);
					total[pair] = sum;
				}
				Kind::Min => total[pair] = old.min(x),
				Kind::Max => total[pair] = old.max(x),
			}
		}
	}
	totals.total = total;
	totals.lost = lost;
}

/// Runs one pass on up to `threads` threads, and returns how many were asked to
/// help. For block b and reduction q, writes SLOTS numbers to `partials` at
/// (b * reductions.len() + q) * SLOTS: [total even, total odd, lost even, lost odd].
///
/// Safety: every input must hold `n` elements, `partials` must have room for
/// every block, and the CPU must have AVX2.
pub unsafe fn reduce_all(
	program: &Program,
	inputs: &[*const f64],
	reductions: &[Reduction],
	partials: *mut f64,
	n: usize,
	threads: usize,
) -> usize {
	let parts = Parts::new(n, SIDE_BY_SIDE * BLOCK, threads);
	let inputs = share(inputs);
	let partials = SharedAddress::new(partials);
	threads::run(threads, &parts, &|parts| {
		// This runs once on every thread that helps.
		unsafe { reduce_parts(program, &unshare(&inputs), reductions, partials.get(), n, parts) };
	})
}

/// Takes parts until none are left. Every part starts at the first of four blocks.
#[target_feature(enable = "avx2")]
unsafe fn reduce_parts(
	program: &Program,
	inputs: &[*const f64],
	reductions: &[Reduction],
	partials: *mut f64,
	n: usize,
	parts: &Parts,
) {
	// Each of the four blocks needs its own temporaries (fewer if the array has fewer blocks).
	let mut workspaces: Vec<Workspace> = Vec::new();
	for _ in 0..n.div_ceil(BLOCK).min(SIDE_BY_SIDE) {
		workspaces.push(Workspace::new(program));
	}
	// Where a block has ended or doesn't exist, it is given identity values, which change nothing.
	let mut padded = [[0.0; CHUNK]; SIDE_BY_SIDE];

	while let Some(range) = parts.take() {
		for first in range.step_by(SIDE_BY_SIDE * BLOCK) {
			// How many elements each of the four blocks has (0 past the array's end).
			let sizes: [usize; SIDE_BY_SIDE] = core::array::from_fn(|k| n.saturating_sub(first + k * BLOCK).min(BLOCK));
			let mut all_totals: Vec<Totals> = Vec::with_capacity(reductions.len());
			for reduction in reductions {
				let start = [all(reduction.kind.identity()); 2];
				all_totals.push(Totals {
					total: start,
					lost: [all(-0.0); 2],
				});
			}

			for offset in (0..sizes[0]).step_by(CHUNK) {
				// How many of this chunk's elements each block has.
				let present = sizes.map(|size| size.saturating_sub(offset).min(CHUNK));
				for k in 0..SIDE_BY_SIDE {
					if present[k] > 0 {
						workspaces[k].run(inputs, first + k * BLOCK + offset, present[k], core::ptr::null_mut());
					}
				}
				// Block 0 is never shorter than the others; round up to a whole pair.
				let len = present[0].next_multiple_of(2);
				for (reduction, totals) in reductions.iter().zip(all_totals.iter_mut()) {
					let mut values = [core::ptr::null(); SIDE_BY_SIDE];
					for k in 0..SIDE_BY_SIDE {
						values[k] = if present[k] == CHUNK {
							workspaces[k].register(reduction.register)
						} else if present[k] == 0 {
							match reduction.kind {
								Kind::Sum => SUM_NOTHING.as_ptr(),
								Kind::Min => MIN_NOTHING.as_ptr(),
								Kind::Max => MAX_NOTHING.as_ptr(),
							}
						} else {
							// The block ends inside this chunk: its values, then identity values.
							let from = workspaces[k].register(reduction.register);
							padded[k] = [reduction.kind.identity(); CHUNK];
							core::ptr::copy_nonoverlapping(from, padded[k].as_mut_ptr(), present[k]);
							padded[k].as_ptr()
						};
					}
					// One loop per kind, so the choice isn't made again for every element.
					match reduction.kind {
						Kind::Sum => add_chunk(Kind::Sum, totals, &values, len),
						Kind::Min => add_chunk(Kind::Min, totals, &values, len),
						Kind::Max => add_chunk(Kind::Max, totals, &values, len),
					}
				}
			}

			for (q, totals) in all_totals.iter().enumerate() {
				for k in 0..SIDE_BY_SIDE {
					if sizes[k] == 0 {
						break;
					}
					let total = to_array(totals.total[k / 2]);
					let lost = to_array(totals.lost[k / 2]);
					let lane = 2 * (k % 2); // blocks 1 and 3 are in the upper half of their Quad
					let at = ((first / BLOCK + k) * reductions.len() + q) * SLOTS;
					let numbers = [total[lane], total[lane + 1], lost[lane], lost[lane + 1]];
					core::ptr::copy_nonoverlapping(numbers.as_ptr(), partials.add(at), SLOTS);
				}
			}
		}
	}
}
