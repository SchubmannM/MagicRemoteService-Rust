pub mod bindings;
pub mod ipk;
pub mod protocol;
pub mod receiver;
pub mod tv;
pub mod win;
pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
