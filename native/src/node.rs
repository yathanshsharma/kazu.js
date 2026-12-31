//! The connection to Node: reading arguments from JavaScript and throwing errors.
//!
//! Node offers native add-ons a set of C functions called Node-API, which stays
//! the same across Node versions. Most add-ons use a library to call it. kazu
//! needs only the few functions below, so it looks them up itself: when Node
//! loads the add-on, `NodeApi::find` asks the operating system for their
//! addresses inside the running Node program.
//!
//! `extern "C"` means "called the way C calls functions". Types in capitals
//! follow the C declarations at https://nodejs.org/api/n-api.html.

use core::ffi::{c_char, c_void, CStr};
use std::sync::OnceLock;

pub type Env = *mut c_void; // which Node environment (main thread or worker) is calling
pub type Value = *mut c_void; // a JavaScript value
pub type Callback = unsafe extern "C" fn(Env, Value) -> Value;
type Status = i32; // 0 means success

// Numbers that Node-API uses for typed array types.
const INT32_ARRAY: i32 = 5;
const FLOAT64_ARRAY: i32 = 8;

#[cfg(windows)] // only compiled on Windows
unsafe fn find_function(name: &CStr) -> *mut c_void {
	#[link(name = "kernel32")]
	extern "system" {
		fn GetModuleHandleA(name: *const c_char) -> *mut c_void;
		fn GetProcAddress(module: *mut c_void, name: *const c_char) -> *mut c_void;
	}
	GetProcAddress(GetModuleHandleA(core::ptr::null()), name.as_ptr())
}

#[cfg(unix)] // Linux and macOS
unsafe fn find_function(name: &CStr) -> *mut c_void {
	extern "C" {
		fn dlopen(file: *const c_char, flags: i32) -> *mut c_void;
		fn dlsym(library: *mut c_void, name: *const c_char) -> *mut c_void;
	}
	const RTLD_LAZY: i32 = 1;
	dlsym(dlopen(core::ptr::null(), RTLD_LAZY), name.as_ptr()) // null: the running program itself
}

// Declares the struct NodeApi with one field per function, and `find`, which
// fills it in (or gives None if this Node lacks one of them).
macro_rules! node_api {
	($($name:ident($($argument:ty),*);)*) => {
		pub struct NodeApi { $($name: unsafe extern "C" fn($($argument),*) -> Status),* }
		impl NodeApi {
			unsafe fn find() -> Option<NodeApi> {
				Some(NodeApi { $($name: {
					let name = concat!(stringify!($name), "\0"); // C text ends with a 0 byte
					let address = find_function(CStr::from_bytes_with_nul(name.as_bytes()).ok()?);
					if address.is_null() {
						return None;
					}
					// Tells Rust that this address is a function of the declared type.
					core::mem::transmute::<*mut c_void, unsafe extern "C" fn($($argument),*) -> Status>(address)
				}),* })
			}
		}
	};
}
node_api! {
	napi_get_cb_info(Env, Value, *mut usize, *mut Value, *mut Value, *mut *mut c_void);
	napi_get_typedarray_info(Env, Value, *mut i32, *mut usize, *mut *mut c_void, *mut Value, *mut usize);
	napi_get_array_length(Env, Value, *mut u32);
	napi_get_element(Env, Value, u32, *mut Value);
	napi_get_value_double(Env, Value, *mut f64);
	napi_create_double(Env, f64, *mut Value);
	napi_create_function(Env, *const c_char, usize, Callback, *mut c_void, *mut Value);
	napi_set_named_property(Env, Value, *const c_char, Value);
	napi_throw_type_error(Env, *const c_char, *const c_char);
}

/// The functions, found once and then shared by all threads.
static NODE: OnceLock<Option<NodeApi>> = OnceLock::new();

fn node() -> Option<&'static NodeApi> {
	NODE.get_or_init(|| unsafe { NodeApi::find() }).as_ref()
}

/// Whether this Node has every function the add-on needs.
pub fn available() -> bool {
	node().is_some()
}

/// The arguments of one call from JavaScript. Each reader gives None when the
/// argument isn't what was asked for.
pub struct Arguments<const COUNT: usize> {
	env: Env,
	values: [Value; COUNT],
}

impl<const COUNT: usize> Arguments<COUNT> {
	pub unsafe fn read(env: Env, info: Value) -> Option<Self> {
		let mut values = [core::ptr::null_mut(); COUNT];
		let mut count = COUNT;
		let nothing = core::ptr::null_mut;
		let status = (node()?.napi_get_cb_info)(env, info, &mut count, values.as_mut_ptr(), nothing(), nothing());
		if status == 0 && count == COUNT {
			Some(Arguments { env, values })
		} else {
			None
		}
	}

	pub unsafe fn number(&self, index: usize) -> Option<f64> {
		let mut number = 0.0;
		let status = (node()?.napi_get_value_double)(self.env, self.values[index], &mut number);
		if status == 0 {
			Some(number)
		} else {
			None
		}
	}

	/// A count: a whole number from 0 up.
	pub unsafe fn count(&self, index: usize) -> Option<usize> {
		let number = self.number(index)?;
		if number >= 0.0 && number <= 9007199254740991.0 && number.fract() == 0.0 {
			Some(number as usize)
		} else {
			None
		}
	}

	/// The address and length of a typed array's data.
	unsafe fn typed_array(&self, value: Value, wanted_type: i32) -> Option<(*mut c_void, usize)> {
		let (mut found_type, mut length, mut data) = (-1, 0, core::ptr::null_mut());
		let nothing = core::ptr::null_mut();
		let info = node()?.napi_get_typedarray_info;
		let status = info(
			self.env,
			value,
			&mut found_type,
			&mut length,
			&mut data,
			nothing,
			core::ptr::null_mut(),
		);
		if status != 0 || found_type != wanted_type || (data.is_null() && length > 0) {
			return None;
		}
		if length == 0 {
			// An empty array may have no address, but Rust wants a non-null one.
			data = core::ptr::NonNull::<f64>::dangling().as_ptr() as *mut c_void;
		}
		Some((data, length))
	}

	pub unsafe fn float64_array(&self, index: usize) -> Option<(*mut f64, usize)> {
		let (data, length) = self.typed_array(self.values[index], FLOAT64_ARRAY)?;
		Some((data as *mut f64, length))
	}

	pub unsafe fn int32_array(&self, index: usize) -> Option<&[i32]> {
		let (data, length) = self.typed_array(self.values[index], INT32_ARRAY)?;
		Some(core::slice::from_raw_parts(data as *const i32, length))
	}

	/// A JavaScript array of Float64Arrays that all have `length` elements.
	pub unsafe fn float64_arrays(&self, index: usize, length: usize) -> Option<Vec<*const f64>> {
		let mut count = 0;
		if (node()?.napi_get_array_length)(self.env, self.values[index], &mut count) != 0 {
			return None;
		}
		let mut arrays = Vec::with_capacity(count as usize);
		for i in 0..count {
			let mut item = core::ptr::null_mut();
			if (node()?.napi_get_element)(self.env, self.values[index], i, &mut item) != 0 {
				return None;
			}
			let (data, found_length) = self.typed_array(item, FLOAT64_ARRAY)?;
			if found_length != length {
				return None;
			}
			arrays.push(data as *const f64);
		}
		Some(arrays)
	}
}

/// Makes the current call throw a TypeError in JavaScript.
pub unsafe fn throw_type_error(env: Env, message: &CStr) {
	if let Some(node) = node() {
		(node.napi_throw_type_error)(env, core::ptr::null(), message.as_ptr());
	}
}

/// Adds a function to the object that JavaScript gets from loading the add-on.
pub unsafe fn export_function(env: Env, exports: Value, name: &CStr, function: Callback) {
	if let Some(node) = node() {
		let mut value = core::ptr::null_mut();
		let length = name.to_bytes().len();
		(node.napi_create_function)(env, name.as_ptr(), length, function, core::ptr::null_mut(), &mut value);
		(node.napi_set_named_property)(env, exports, name.as_ptr(), value);
	}
}

/// Adds a number to that object.
pub unsafe fn export_number(env: Env, exports: Value, name: &CStr, number: f64) {
	if let Some(node) = node() {
		(node.napi_set_named_property)(env, exports, name.as_ptr(), self::number(env, number));
	}
}

/// A JavaScript number.
pub unsafe fn number(env: Env, number: f64) -> Value {
	let mut value = core::ptr::null_mut();
	if let Some(node) = node() {
		(node.napi_create_double)(env, number, &mut value);
	}
	value
}
