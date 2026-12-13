use std::{fs::File, io::Read, path::Path};

use tinymist_std::ReadAllOnce;
use typst::diag::{FileError, FileResult};

use crate::{Bytes, PathAccessModel};

#[cfg(unix)]
use std::{collections::HashMap, os::unix::fs::MetadataExt, sync::LazyLock};

#[cfg(unix)]
use crate::ImmutPath;

// The dynamic access model and file watcher both pass Bytes through unchanged.
// Keep provenance tied to the backing allocation, including across their clones.
#[cfg(unix)]
static READ_PATHS: LazyLock<parking_lot::Mutex<HashMap<usize, ReadPath>>> =
    LazyLock::new(Default::default);

#[cfg(unix)]
struct ReadPath {
    requested: ImmutPath,
    canonical: ImmutPath,
}

#[cfg(unix)]
struct ObservedBytes(Vec<u8>);

#[cfg(unix)]
impl AsRef<[u8]> for ObservedBytes {
    fn as_ref(&self) -> &[u8] {
        &self.0
    }
}

#[cfg(unix)]
impl Drop for ObservedBytes {
    fn drop(&mut self) {
        READ_PATHS.lock().remove(&(self.0.as_ptr() as usize));
    }
}

/// Provides SystemAccessModel that makes access to the local file system for
/// system compilation.
#[derive(Debug, Clone, Copy)]
pub struct SystemAccessModel;

impl SystemAccessModel {
    fn stat(&self, src: &Path) -> std::io::Result<SystemFileMeta> {
        let meta = std::fs::metadata(src)?;
        Ok(SystemFileMeta {
            is_dir: meta.is_dir(),
        })
    }

    /// Returns the canonical path proven by the system read that produced these bytes.
    pub(crate) fn observed_path(requested: &Path, bytes: &Bytes) -> Option<crate::ImmutPath> {
        #[cfg(unix)]
        {
            let paths = READ_PATHS.lock();
            let path = paths.get(&(bytes.as_slice().as_ptr() as usize))?;
            (path.requested.as_ref() == requested).then(|| path.canonical.clone())
        }
        #[cfg(not(unix))]
        {
            let _ = (requested, bytes);
            None
        }
    }
}

#[cfg(unix)]
fn observed_path(src: &Path, file: &File) -> Option<ImmutPath> {
    let opened = file.metadata().ok()?;
    if !opened.is_file() {
        return None;
    }
    let path = src.canonicalize().ok()?;
    let resolved = path.symlink_metadata().ok()?;
    (resolved.is_file() && (opened.dev(), opened.ino()) == (resolved.dev(), resolved.ino()))
        .then(|| path.into())
}

impl PathAccessModel for SystemAccessModel {
    fn content(&self, src: &Path) -> FileResult<Bytes> {
        let f = |e| FileError::from_io(e, src);
        let mut buf = Vec::<u8>::new();

        let meta = self.stat(src).map_err(f)?;

        if meta.is_dir {
            return Err(FileError::IsDirectory);
        }

        let mut file = File::open(src).map_err(f)?;
        #[cfg(unix)]
        let canonical = observed_path(src, &file);
        file.read_to_end(&mut buf).map_err(f)?;
        #[cfg(unix)]
        if let Some(canonical) = canonical {
            // Even empty reads must own a unique backing allocation.
            buf.reserve(1);
            READ_PATHS.lock().insert(
                buf.as_ptr() as usize,
                ReadPath {
                    requested: src.into(),
                    canonical,
                },
            );
            return Ok(Bytes::new(ObservedBytes(buf)));
        }
        Ok(Bytes::new(buf))
    }
}

/// Lazily opened file entry corresponding to a file in the local file system.
///
/// This is used by font loading instead of the [`SystemAccessModel`].
#[derive(Debug)]
pub struct LazyFile {
    path: std::path::PathBuf,
    file: Option<std::io::Result<File>>,
}

impl LazyFile {
    /// Create a new [`LazyFile`] with the given path.
    pub fn new(path: std::path::PathBuf) -> Self {
        Self { path, file: None }
    }
}

impl ReadAllOnce for LazyFile {
    fn read_all(mut self, buf: &mut Vec<u8>) -> std::io::Result<usize> {
        let mut file = self.file.get_or_insert_with(|| File::open(&self.path));
        let Ok(file) = &mut file else {
            let err = file.as_ref().unwrap_err();
            // todo: clone error or hide error
            return Err(std::io::Error::new(err.kind(), err.to_string()));
        };

        file.read_to_end(buf)
    }
}

/// Meta data of a file in the local file system.
#[derive(Debug, Clone, Copy)]
pub struct SystemFileMeta {
    is_dir: bool,
}
