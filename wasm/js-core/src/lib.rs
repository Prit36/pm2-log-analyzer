//! Calls between the Wasm cores and JavaScript. `src/wasm/core.ts` is the other side.
//!
//! An argument is always one Wasm value: a number, a pointer to a [`Buffer`] that JavaScript
//! filled, a pointer to an object, or the number of a JavaScript function. A result other than
//! a number goes to JavaScript through an import, which copies it, so that Rust can free it.

#[cfg(target_arch = "wasm32")]
mod calls;
#[cfg(target_arch = "wasm32")]
pub use calls::*;

#[cfg(not(target_arch = "wasm32"))]
mod native;
#[cfg(not(target_arch = "wasm32"))]
pub use native::*;

/// Exports the methods of a type, or a function, under their own names. `new` is what
/// JavaScript's `new` calls. Signatures name the type instead of using `Self`.
#[macro_export]
macro_rules! export {
    ($(#[$meta:meta])* impl $type:ident { $(
        $(#[$method_meta:meta])*
        pub fn $name:ident($($parameters:tt)*) $(-> $result:ty)? $body:block
    )* }) => {
        $(#[$meta])*
        impl $type { $(
            $(#[$method_meta])*
            pub fn $name($($parameters)*) $(-> $result)? $body
        )* }

        #[cfg(target_arch = "wasm32")]
        const _: () = {
            impl $crate::Object for $type {}

            #[unsafe(export_name = concat!(stringify!($type), ".free"))]
            unsafe extern "C" fn free(object: *mut $type) {
                if !object.is_null() {
                    // SAFETY: JavaScript passes what a constructor returned, and only once.
                    drop(unsafe { Box::from_raw(object) });
                }
            }

            $( $crate::export_method!($type $name ($($parameters)*) [$($result)?]); )*
        };
    };
    ($(#[$meta:meta])* pub fn $name:ident($($argument:ident: $type:ty),* $(,)?)
        $(-> $result:ty)? $body:block) => {
        $(#[$meta])*
        pub fn $name($($argument: $type),*) $(-> $result)? $body

        #[cfg(target_arch = "wasm32")]
        const _: () = {
            $crate::export_call!([stringify!($name)] $name () ($($argument: $type),*)
                [$($result)?]);
        };
    };
}

#[doc(hidden)]
#[macro_export]
macro_rules! export_method {
    ($type:ident $name:ident (&mut self $(, $argument:ident: $kind:ty)* $(,)?) $result:tt) => {
        $crate::export_call!([concat!(stringify!($type), ".", stringify!($name))]
            $type::$name (this: $type) ($($argument: $kind),*) $result);
    };
    ($type:ident $name:ident (&self $(, $argument:ident: $kind:ty)* $(,)?) $result:tt) => {
        $crate::export_call!([concat!(stringify!($type), ".", stringify!($name))]
            $type::$name (this: $type) ($($argument: $kind),*) $result);
    };
    ($type:ident $name:ident ($($argument:ident: $kind:ty),* $(,)?) $result:tt) => {
        $crate::export_call!([concat!(stringify!($type), ".", stringify!($name))]
            $type::$name () ($($argument: $kind),*) $result);
    };
}

#[doc(hidden)]
#[macro_export]
macro_rules! export_call {
    ([$export:expr] $($path:ident)::+ ($($this:ident: $object:ty)?)
        ($($argument:ident: $type:ty),*) [$($result:ty)?]) => {
        const _: () = {
            #[unsafe(export_name = $export)]
            unsafe extern "C" fn call(
                $($this: *mut $object,)?
                $($argument: <$type as $crate::Argument>::Raw),*
            ) $(-> <$result as $crate::Return>::Raw)? {
                // SAFETY: JavaScript passes what these types expect, and what they hold lives
                // until the call has ended.
                unsafe {
                    $(let mut $argument = <$type as $crate::Argument>::hold($argument);)*
                    let result = $($path)::+(
                        $($crate::object($this),)?
                        $(<$type as $crate::Argument>::get(&mut $argument)),*
                    );
                    $crate::Return::give(result)
                }
            }
        };
    };
}
