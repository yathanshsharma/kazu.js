//! kazu's native engine: an add-on for Node, written in Rust.
//!
//! Start reading here. JavaScript (src/native/) turns a formula into a short
//! list of steps, and this add-on runs them. It has three functions:
//!     run      the element-wise part of a formula        program.rs
//!     reduce   one pass of sum, amin and amax            reduce.rs
//!     stop     ends the helper threads                   threads.rs
//!
//! The other files: math.rs (exp, log, erf, erfc, ncdf), simd.rs (four numbers
//! at once), node.rs (talking to Node) and constants.rs (written by a script).
//!
//! Rust in one minute:
//! - `let x = 1` can't change afterwards; `let mut x = 1` can.
//! - `&x` lends a value for reading, `&mut x` for changing. The compiler checks
//!   that nothing is used after it's gone or changed behind a reader's back.
//! - A function returns its last line if that line has no `;`.
//! - `Option<T>` is either `Some(value)` or `None`, instead of null.
//! - `unsafe` marks the parts the compiler can't check: here, calls into Node,
//!   raw memory addresses and CPU instructions. Every argument is checked
//!   before such code runs, because a mistake there could crash Node.

// Lets the lists of coefficients keep every digit of their published values.
#![allow(clippy::excessive_precision, clippy::approx_constant)]

mod constants;
mod math;
mod node;
mod program;
mod reduce;
mod simd;
mod threads;

use node::{Arguments, Env, Value};
use program::Program;
use reduce::{Kind, Reduction, BLOCK, SLOTS};

/// Changes whenever the lists sent from JavaScript change meaning. kazu ignores
/// an add-on whose number differs from FORMAT in src/native/load.js.
const FORMAT: f64 = 2.0;

/// run(code, numbers, temps, inputs, out, threads): computes the element-wise
/// part, and returns the number of threads used.
unsafe extern "C" fn run(env: Env, info: Value) -> Value {
	number_or_error(env, try_run(env, info))
}

/// Gives JavaScript the number, or throws a TypeError if there is none.
unsafe fn number_or_error(env: Env, result: Option<usize>) -> Value {
	match result {
		Some(number) => node::number(env, number as f64),
		None => {
			node::throw_type_error(env, c"kazu: invalid arguments for the native engine");
			core::ptr::null_mut() // undefined, in JavaScript
		}
	}
}

unsafe fn try_run(env: Env, info: Value) -> Option<usize> {
	let arguments = Arguments::<6>::read(env, info)?;
	let (numbers, number_count) = arguments.float64_array(1)?;
	let numbers = core::slice::from_raw_parts(numbers, number_count);
	let (out, n) = arguments.float64_array(4)?;
	let inputs = arguments.float64_arrays(3, n)?;
	let program = Program::new(
		arguments.int32_array(0)?,
		inputs.len(),
		arguments.count(2)?,
		numbers,
		true,
	)?;
	Some(program::run_all(&program, &inputs, out, n, arguments.count(5)?))
}

/// reduce(code, numbers, temps, inputs, reductions, partials, n, threads): one
/// reduction pass, and returns the number of threads used. `reductions` holds
/// two numbers each: the kind, and the argument's register.
unsafe extern "C" fn reduce(env: Env, info: Value) -> Value {
	number_or_error(env, try_reduce(env, info))
}

unsafe fn try_reduce(env: Env, info: Value) -> Option<usize> {
	let arguments = Arguments::<8>::read(env, info)?;
	let (numbers, number_count) = arguments.float64_array(1)?;
	let numbers = core::slice::from_raw_parts(numbers, number_count);
	let n = arguments.count(6)?;
	let inputs = arguments.float64_arrays(3, n)?;
	let program = Program::new(
		arguments.int32_array(0)?,
		inputs.len(),
		arguments.count(2)?,
		numbers,
		false,
	)?;
	debug_assert_eq!(program.inputs(), inputs.len());

	let mut reductions = Vec::new();
	for pair in arguments.int32_array(4)?.chunks(2) {
		let register = usize::try_from(*pair.get(1)?).ok()?;
		if register >= program.registers() {
			return None;
		}
		reductions.push(Reduction {
			kind: Kind::from_number(pair[0])?,
			register,
		});
	}

	let (partials, partial_count) = arguments.float64_array(5)?;
	let needed = n.div_ceil(BLOCK).checked_mul(reductions.len() * SLOTS)?;
	if partial_count < needed {
		return None;
	}
	Some(reduce::reduce_all(
		&program,
		&inputs,
		&reductions,
		partials,
		n,
		arguments.count(7)?,
	))
}

/// stop(): ends the helper threads. The next call that needs them starts new ones.
unsafe extern "C" fn stop(_env: Env, _info: Value) -> Value {
	threads::stop();
	core::ptr::null_mut()
}

/// Node calls this when it loads the add-on. On a CPU without AVX2 the add-on
/// offers nothing, and kazu uses WebAssembly instead.
#[no_mangle] // keep this exact name, which Node looks for
pub unsafe extern "C" fn napi_register_module_v1(env: Env, exports: Value) -> Value {
	if std::is_x86_feature_detected!("avx2") && node::available() {
		node::export_number(env, exports, c"format", FORMAT);
		node::export_function(env, exports, c"run", run);
		node::export_function(env, exports, c"reduce", reduce);
		node::export_function(env, exports, c"stop", stop);
	}
	exports
}
