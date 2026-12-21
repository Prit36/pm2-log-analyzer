//! Decoders for the RAR4 family and RAR5.
//!
//! Crate-private: an archive is read through [`RarArchive`] and its [`Entry`]
//! handle, never by driving a decoder directly.
//!
//! [`RarArchive`]: crate::RarArchive
//! [`Entry`]: crate::Entry

pub mod lz;
pub(crate) mod policy;
pub mod rar4;
pub(crate) mod rar4_old;
