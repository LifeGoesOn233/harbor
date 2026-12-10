pub mod adapter;
pub mod config;
pub mod discovery;
pub mod fs;
pub mod git;
pub mod path;
pub mod preset;
pub mod search;
pub mod ssh_config;

use thiserror::Error;

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid path: {0}")]
    InvalidPath(String),
    #[error("path escapes workspace root: {0}")]
    PathEscape(String),
    #[error("failed to parse .harbor.toml: {0}")]
    ConfigParse(#[from] toml::de::Error),
    #[error("git error: {0}")]
    Git(String),
}

pub type CoreResult<T> = Result<T, CoreError>;
