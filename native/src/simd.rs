//! `Quad`: four doubles that the CPU works on at once.
//!
//! This file wraps Intel's AVX2 instructions so the math in math.rs can be
//! written as ordinary formulas: `a * b + c` on Quads is four multiplications
//! and four additions. Rust calls the instructions through functions with long
//! names, such as `_mm256_add_pd` ("add packed doubles, 256 bits").
//!
//! Rust notes for this file:
//! - `struct Quad(__m256d)` is a type with one unnamed field, read as `x.0`.
//! - `impl Add for Quad` says what `+` means for two Quads.
//! - `#[inline(always)]` pastes the function's code into its caller, so these
//!   small wrappers cost nothing.
//! - `unsafe { ... }` marks code whose correctness Rust can't check by itself.
//!   Here the promise is that the CPU has AVX2; lib.rs checks that before any
//!   of this can run.
//!
//! Fused multiply-add (FMA) is deliberately never used. It rounds once where
//! `a * b + c` rounds twice, so results would differ from the other engines.

use core::arch::x86_64::*;
use core::ops::{Add, BitAnd, BitOr, BitXor, Div, Mul, Neg, Sub};

#[derive(Clone, Copy)]
pub struct Quad(__m256d);

// The operators. This macro writes the same few lines once per operator.
macro_rules! operator {
	($trait:ident, $method:ident, $instruction:ident) => {
		impl $trait for Quad {
			type Output = Quad;
			#[inline(always)]
			fn $method(self, other: Quad) -> Quad {
				unsafe { Quad($instruction(self.0, other.0)) }
			}
		}
	};
}
operator!(Add, add, _mm256_add_pd);
operator!(Sub, sub, _mm256_sub_pd);
operator!(Mul, mul, _mm256_mul_pd);
operator!(Div, div, _mm256_div_pd);
// Bitwise operators, for masks and for sign bits.
operator!(BitAnd, bitand, _mm256_and_pd);
operator!(BitOr, bitor, _mm256_or_pd);
operator!(BitXor, bitxor, _mm256_xor_pd);

impl Neg for Quad {
	type Output = Quad;
	#[inline(always)]
	fn neg(self) -> Quad {
		self ^ all(-0.0) // -0.0 is only a sign bit, so this flips the sign
	}
}

/// The same number in all four places.
#[inline(always)]
pub fn all(value: f64) -> Quad {
	unsafe { Quad(_mm256_set1_pd(value)) }
}

/// The double whose upper 32 bits are `high` and lower 32 bits are 0, four times.
#[inline(always)]
pub fn all_from_high_word(high: u32) -> Quad {
	all(f64::from_bits((high as u64) << 32))
}

/// Reads four doubles from memory, starting at `from`.
#[inline(always)]
pub unsafe fn load(from: *const f64) -> Quad {
	Quad(_mm256_loadu_pd(from))
}

/// Writes four doubles to memory, starting at `to`.
#[inline(always)]
pub unsafe fn store(to: *mut f64, value: Quad) {
	_mm256_storeu_pd(to, value.0)
}

/// Two doubles from `first` and two from `second`, as one Quad.
#[inline(always)]
pub unsafe fn load_pairs(first: *const f64, second: *const f64) -> Quad {
	let low = _mm256_castpd128_pd256(_mm_loadu_pd(first));
	Quad(_mm256_insertf128_pd::<1>(low, _mm_loadu_pd(second)))
}

/// The four doubles as an ordinary array.
#[inline(always)]
pub fn to_array(value: Quad) -> [f64; 4] {
	let mut array = [0.0; 4];
	unsafe { store(array.as_mut_ptr(), value) };
	array
}

/// An ordinary array as a Quad.
#[inline(always)]
pub fn from_array(array: [f64; 4]) -> Quad {
	unsafe { load(array.as_ptr()) }
}

/// Picks per place: `a` where `mask` is set, otherwise `b`. This replaces
/// `if`, because the four numbers may need different answers.
#[inline(always)]
pub fn select(mask: Quad, a: Quad, b: Quad) -> Quad {
	unsafe { Quad(_mm256_blendv_pd(b.0, a.0, mask.0)) }
}

// Comparisons give a mask: all 64 bits set where true, all clear where false.
// OQ means false when a number is NaN, and UQ means true, as in JavaScript.
macro_rules! comparison {
	($method:ident, $rule:ident) => {
		#[inline(always)]
		pub fn $method(self, other: Quad) -> Quad {
			unsafe { Quad(_mm256_cmp_pd::<$rule>(self.0, other.0)) }
		}
	};
}

impl Quad {
	comparison!(lt, _CMP_LT_OQ);
	comparison!(le, _CMP_LE_OQ);
	comparison!(gt, _CMP_GT_OQ);
	comparison!(ge, _CMP_GE_OQ);
	comparison!(eq, _CMP_EQ_OQ);
	comparison!(ne, _CMP_NEQ_UQ);

	#[inline(always)]
	pub fn abs(self) -> Quad {
		unsafe { Quad(_mm256_andnot_pd(all(-0.0).0, self.0)) } // clears the sign bit
	}

	#[inline(always)]
	pub fn sqrt(self) -> Quad {
		unsafe { Quad(_mm256_sqrt_pd(self.0)) }
	}

	/// Rounds towards zero.
	#[inline(always)]
	pub fn trunc(self) -> Quad {
		unsafe { Quad(_mm256_round_pd::<{ _MM_FROUND_TO_ZERO | _MM_FROUND_NO_EXC }>(self.0)) }
	}

	/// Math.min: NaN wins, and -0 is below 0. The CPU's own min returns its
	/// second argument in both cases, so it's asked both ways round and the
	/// answers are combined.
	#[inline(always)]
	pub fn min(self, other: Quad) -> Quad {
		let (a, b) = unsafe {
			(
				Quad(_mm256_min_pd(self.0, other.0)),
				Quad(_mm256_min_pd(other.0, self.0)),
			)
		};
		let nan = self.unordered(other);
		select(nan, self + other, a | b)
	}

	/// Math.max: NaN wins, and 0 is above -0.
	#[inline(always)]
	pub fn max(self, other: Quad) -> Quad {
		let (a, b) = unsafe {
			(
				Quad(_mm256_max_pd(self.0, other.0)),
				Quad(_mm256_max_pd(other.0, self.0)),
			)
		};
		let nan = self.unordered(other);
		select(nan, self + other, a & b)
	}

	/// True where either number is NaN.
	#[inline(always)]
	fn unordered(self, other: Quad) -> Quad {
		unsafe { Quad(_mm256_cmp_pd::<_CMP_UNORD_Q>(self.0, other.0)) }
	}

	/// For a mask: one bit per place, in the low four bits of a number.
	#[inline(always)]
	fn mask_bits(self) -> i32 {
		unsafe { _mm256_movemask_pd(self.0) }
	}

	/// For a mask: is it set in at least one place?
	#[inline(always)]
	pub fn any(self) -> bool {
		self.mask_bits() != 0
	}

	/// For a mask: is it set in all four places?
	#[inline(always)]
	pub fn every(self) -> bool {
		self.mask_bits() == 0b1111
	}

	/// The same 256 bits, seen as four 64-bit whole numbers.
	#[inline(always)]
	pub fn to_ints(self) -> Ints {
		unsafe { Ints(_mm256_castpd_si256(self.0)) }
	}
}

/// Four 64-bit whole numbers, for working on the bits of doubles.
#[derive(Clone, Copy)]
pub struct Ints(__m256i);

macro_rules! int_operator {
	($trait:ident, $method:ident, $instruction:ident) => {
		impl $trait for Ints {
			type Output = Ints;
			#[inline(always)]
			fn $method(self, other: Ints) -> Ints {
				unsafe { Ints($instruction(self.0, other.0)) }
			}
		}
	};
}
int_operator!(Add, add, _mm256_add_epi64);
int_operator!(Sub, sub, _mm256_sub_epi64);
int_operator!(BitAnd, bitand, _mm256_and_si256);
int_operator!(BitOr, bitor, _mm256_or_si256);
int_operator!(BitXor, bitxor, _mm256_xor_si256);

/// The same whole number in all four places.
#[inline(always)]
pub fn all_int(value: i64) -> Ints {
	unsafe { Ints(_mm256_set1_epi64x(value)) }
}

impl Ints {
	/// Moves the bits left by BITS places. `<const BITS: i32>` is a number that
	/// must be known when the code is compiled: `x.shift_left::<52>()`.
	#[inline(always)]
	pub fn shift_left<const BITS: i32>(self) -> Ints {
		unsafe { Ints(_mm256_slli_epi64::<BITS>(self.0)) }
	}

	/// Moves the bits right, filling with zeros.
	#[inline(always)]
	pub fn shift_right<const BITS: i32>(self) -> Ints {
		unsafe { Ints(_mm256_srli_epi64::<BITS>(self.0)) }
	}

	/// A mask, set where self > other.
	#[inline(always)]
	pub fn gt(self, other: Ints) -> Quad {
		unsafe { Ints(_mm256_cmpgt_epi64(self.0, other.0)).to_quad() }
	}

	/// The same 256 bits, seen as four doubles.
	#[inline(always)]
	pub fn to_quad(self) -> Quad {
		unsafe { Quad(_mm256_castsi256_pd(self.0)) }
	}
}
