//! A formula as a list of simple steps, and the loop that runs it.
//!
//! JavaScript (src/native/program.js) turns `a * b + c` into a program:
//!     temp0 = a * b
//!     out   = temp0 + c
//! Running each step over a whole array would need full-size temporary arrays.
//! Instead the arrays are cut into chunks of CHUNK elements, and all steps run
//! on one chunk before the next. The temporaries are then small enough to stay
//! in the CPU's fastest cache.
//!
//! Every value a step can use has a number, its "register":
//!     0, 1, ...       the input arrays
//!     then            the temporaries
//!     then            plain numbers, each stored as a chunk filled with it
//!
//! Rust notes: `*const f64` and `*mut f64` are pointers (raw memory addresses)
//! to read from and to write to, and `p.add(i)` is the address i elements
//! further on. Rust can't check pointers, so using them is `unsafe`; that's why
//! `Program::new` checks every register number before anything runs.

use crate::math;
use crate::simd::*;
use crate::threads::{self, Parts, SharedAddress};

/// Elements per chunk: 2 KB per value. A multiple of 4.
pub const CHUNK: usize = 256;

/// Numbers per step in the list from JavaScript: operation, target, and three sources.
const STEP_SIZE: usize = 5;
/// The target number that means "the output array".
const TO_OUT: i32 = -1;

/// Must match OPERATIONS in src/native/program.js, in the same order.
#[rustfmt::skip] // keeps the lists below compact
#[derive(Clone, Copy, PartialEq)]
enum Operation {
	Copy, Neg, Not, Sqrt, Exp, Log, Erf, Erfc, Ncdf, Abs, Square, // one source
	Add, Sub, Mul, Div, Lt, Gt, Le, Ge, Eq, Ne, And, Or, Min, Max, // two sources
	Where, // three sources
}
use Operation::*;
#[rustfmt::skip]
const OPERATIONS: [Operation; 26] = [
	Copy, Neg, Not, Sqrt, Exp, Log, Erf, Erfc, Ncdf, Abs, Square,
	Add, Sub, Mul, Div, Lt, Gt, Le, Ge, Eq, Ne, And, Or, Min, Max,
	Where,
];

struct Step {
	operation: Operation,
	target: Option<usize>, // a register, or None for the output array
	sources: [usize; 3],
}

pub struct Program {
	steps: Vec<Step>, // Vec is a growable list
	inputs: usize,    // how many input arrays
	temps: usize,     // how many temporaries
	numbers: Vec<f64>,
}

impl Program {
	/// Reads and checks a program. `None` means it isn't valid.
	/// `?` after a value means "if this is None, return None now".
	pub fn new(code: &[i32], inputs: usize, temps: usize, numbers: &[f64], has_out: bool) -> Option<Program> {
		if code.len() % STEP_SIZE != 0 || temps > code.len() {
			return None;
		}
		let registers = inputs + temps + numbers.len();
		let mut steps = Vec::with_capacity(code.len() / STEP_SIZE);
		for part in code.chunks_exact(STEP_SIZE) {
			let operation = *OPERATIONS.get(usize::try_from(part[0]).ok()?)?;
			let target = if part[1] == TO_OUT && has_out {
				None
			} else {
				let register = usize::try_from(part[1]).ok()?;
				if register < inputs || register >= inputs + temps {
					return None; // steps may only write to temporaries
				}
				Some(register)
			};
			let mut sources = [0; 3];
			for i in 0..3 {
				sources[i] = usize::try_from(part[2 + i]).ok()?;
				if sources[i] >= registers {
					return None;
				}
			}
			steps.push(Step {
				operation,
				target,
				sources,
			});
		}
		Some(Program {
			steps,
			inputs,
			temps,
			numbers: numbers.to_vec(),
		})
	}

	pub fn inputs(&self) -> usize {
		self.inputs
	}

	pub fn registers(&self) -> usize {
		self.inputs + self.temps + self.numbers.len()
	}
}

/// Memory for one chunk of values, placed on a 64-byte boundary (a cache line).
/// The extra 24 elements keep neighbouring temporaries from landing exactly
/// 4 KB apart, where Intel CPUs confuse their addresses and slow down.
#[repr(C, align(64))]
#[derive(Clone, Copy)]
struct ChunkMemory([f64; CHUNK + 24]);

/// The working memory for running a program: where each register's chunk is.
pub struct Workspace<'a> {
	program: &'a Program,
	owned: Vec<ChunkMemory>,    // temporaries, filled numbers, padded inputs, padded output
	registers: Vec<*const f64>, // the address of each register's current chunk
}

impl<'a> Workspace<'a> {
	pub fn new(program: &'a Program) -> Workspace<'a> {
		let temps_and_numbers = program.temps + program.numbers.len();
		let mut owned = vec![ChunkMemory([0.0; CHUNK + 24]); temps_and_numbers + program.inputs + 1];
		for (i, number) in program.numbers.iter().enumerate() {
			owned[program.temps + i].0 = [*number; CHUNK + 24];
		}
		let mut registers = vec![core::ptr::null(); program.inputs];
		for memory in &owned[..temps_and_numbers] {
			registers.push(memory.0.as_ptr());
		}
		Workspace {
			program,
			owned,
			registers,
		}
	}

	/// The address of a register's values, after `run`.
	pub fn register(&self, index: usize) -> *const f64 {
		self.registers[index]
	}

	/// Runs the program on `len` elements (1 to CHUNK) of every input, from
	/// element `start`. Results go to `out` if the program writes there.
	///
	/// Safety: every input must hold at least `start + len` elements, and `out`
	/// at least `len` if the program uses it. The CPU must have AVX2.
	#[target_feature(enable = "avx2")]
	pub unsafe fn run(&mut self, inputs: &[*const f64], start: usize, len: usize, out: *mut f64) {
		let program = self.program;
		let first_padded = program.temps + program.numbers.len();
		let whole = len % 4 == 0;
		for (i, input) in inputs.iter().enumerate() {
			let from = input.add(start);
			self.registers[i] = if whole {
				from
			} else {
				// The steps below always work on four elements at a time. So that
				// they never read past an input's end, work on a padded copy.
				let copy = &mut self.owned[first_padded + i].0;
				core::ptr::copy_nonoverlapping(from, copy.as_mut_ptr(), len);
				copy[len..(len + 3)].fill(*from.add(len - 1));
				copy.as_ptr()
			};
		}
		// Likewise, a chunk that isn't a multiple of four goes to `out` through a copy.
		let padded_out = self.owned[first_padded + program.inputs].0.as_mut_ptr();
		let real_out = if whole { out } else { padded_out };
		let rounded = len.next_multiple_of(4);

		for step in &program.steps {
			let to = match step.target {
				Some(register) => self.owned[register - program.inputs].0.as_mut_ptr(),
				None => real_out,
			};
			let [a, b, c] = step.sources.map(|register| self.registers[register]);
			run_step(step.operation, to, a, b, c, rounded);
		}
		if !whole && !out.is_null() {
			core::ptr::copy_nonoverlapping(padded_out, out, len);
		}
	}
}

// Loops over a chunk, four elements at a time, for functions of one, two and
// three values. `f: impl Fn(Quad) -> Quad` means "f is a function from a Quad
// to a Quad"; Rust writes a separate, fully inlined loop for each one passed in.

#[inline(always)]
unsafe fn each1(to: *mut f64, a: *const f64, len: usize, f: impl Fn(Quad) -> Quad) {
	for i in (0..len).step_by(4) {
		store(to.add(i), f(load(a.add(i))));
	}
}

#[inline(always)]
unsafe fn each2(to: *mut f64, a: *const f64, b: *const f64, len: usize, f: impl Fn(Quad, Quad) -> Quad) {
	for i in (0..len).step_by(4) {
		store(to.add(i), f(load(a.add(i)), load(b.add(i))));
	}
}

/// Runs one step on a chunk. `|a, b| a + b` is a small function written in
/// place, like `(a, b) => a + b` in JavaScript.
#[target_feature(enable = "avx2")]
unsafe fn run_step(operation: Operation, to: *mut f64, a: *const f64, b: *const f64, c: *const f64, len: usize) {
	// A comparison's mask, as 1 or 0.
	#[inline(always)]
	fn one_or_zero(mask: Quad) -> Quad {
		mask & all(1.0)
	}
	// Anything but 0 counts as true, NaN included.
	#[inline(always)]
	fn truth(x: Quad) -> Quad {
		x.ne(all(0.0))
	}
	match operation {
		Copy => each1(to, a, len, |a| a),
		Neg => each1(to, a, len, |a| -a),
		Not => each1(to, a, len, |a| one_or_zero(a.eq(all(0.0)))),
		Sqrt => each1(to, a, len, |a| a.sqrt()),
		Exp => each1(to, a, len, |a| math::exp(a)),
		Log => each1(to, a, len, |a| math::log(a)),
		Erf => each1(to, a, len, |a| math::erf(a)),
		Erfc => each1(to, a, len, |a| math::erfc(a)),
		Ncdf => each1(to, a, len, |a| math::ncdf(a)),
		Abs => each1(to, a, len, |a| a.abs()),
		Square => each1(to, a, len, |a| a * a),
		Add => each2(to, a, b, len, |a, b| a + b),
		Sub => each2(to, a, b, len, |a, b| a - b),
		Mul => each2(to, a, b, len, |a, b| a * b),
		Div => each2(to, a, b, len, |a, b| a / b),
		Lt => each2(to, a, b, len, |a, b| one_or_zero(a.lt(b))),
		Gt => each2(to, a, b, len, |a, b| one_or_zero(a.gt(b))),
		Le => each2(to, a, b, len, |a, b| one_or_zero(a.le(b))),
		Ge => each2(to, a, b, len, |a, b| one_or_zero(a.ge(b))),
		Eq => each2(to, a, b, len, |a, b| one_or_zero(a.eq(b))),
		Ne => each2(to, a, b, len, |a, b| one_or_zero(a.ne(b))),
		And => each2(to, a, b, len, |a, b| one_or_zero(truth(a) & truth(b))),
		Or => each2(to, a, b, len, |a, b| one_or_zero(truth(a) | truth(b))),
		Min => each2(to, a, b, len, |a, b| a.min(b)),
		Max => each2(to, a, b, len, |a, b| a.max(b)),
		Where => {
			for i in (0..len).step_by(4) {
				let picked = select(truth(load(a.add(i))), load(b.add(i)), load(c.add(i)));
				store(to.add(i), picked);
			}
		}
	}
}

/// The element-wise part of a formula: runs the program over all `n` elements
/// on up to `threads` threads, and writes the results to `out`. Returns how many
/// threads were asked to help.
///
/// Safety: every input and `out` must hold `n` elements, and the CPU must have AVX2.
pub unsafe fn run_all(program: &Program, inputs: &[*const f64], out: *mut f64, n: usize, threads: usize) -> usize {
	let parts = Parts::new(n, CHUNK, threads);
	let inputs = share(inputs);
	let out = SharedAddress::new(out);
	threads::run(threads, &parts, &|parts| {
		// This runs once on every thread that helps.
		let inputs = unshare(&inputs);
		let mut workspace = Workspace::new(program);
		while let Some(range) = parts.take() {
			for start in range.clone().step_by(CHUNK) {
				let len = CHUNK.min(range.end - start);
				unsafe { workspace.run(&inputs, start, len, out.get().add(start)) };
			}
		}
	})
}

/// The input addresses in a form that threads can share, and back.
pub fn share(inputs: &[*const f64]) -> Vec<SharedAddress> {
	inputs
		.iter()
		.map(|input| SharedAddress::new(input.cast_mut()))
		.collect()
}
pub fn unshare(inputs: &[SharedAddress]) -> Vec<*const f64> {
	inputs.iter().map(|input| input.get().cast_const()).collect()
}
