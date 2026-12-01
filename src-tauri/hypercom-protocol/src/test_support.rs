use crate::auth::store::secure_directory;
use std::{
    fs, io,
    path::{Path, PathBuf},
};

/// Scratch space for fixtures that exercise the real credential store.
pub(crate) struct PrivateScratch(PathBuf);

impl PrivateScratch {
    pub(crate) fn new() -> Self {
        Self::try_new().expect("create private protocol test directory")
    }

    pub(crate) fn path(&self) -> &Path {
        &self.0
    }

    #[cfg(unix)]
    fn try_new() -> io::Result<Self> {
        Self::create_under(&fs::canonicalize(std::env::temp_dir())?)
    }

    #[cfg(windows)]
    fn try_new() -> io::Result<Self> {
        use windows_sys::Win32::UI::Shell::{FOLDERID_LocalAppData, FOLDERID_LocalAppDataLow};

        // %TEMP% (including a CI runner's temp dir) need not have a private
        // ancestor ACL. Low-integrity test executables also cannot write to
        // normal LocalAppData; use the OS's existing LocalLow folder in that case.
        let local = known_folder(&FOLDERID_LocalAppData).and_then(|p| Self::create_under(&p));
        match local {
            Ok(scratch) => Ok(scratch),
            Err(local_error) => known_folder(&FOLDERID_LocalAppDataLow)
                .and_then(|p| Self::create_under(&p))
                .map_err(|low_error| {
                    io::Error::new(
                        low_error.kind(),
                        format!("LocalAppData: {local_error}; LocalAppDataLow: {low_error}"),
                    )
                }),
        }
    }

    fn create_under(base: &Path) -> io::Result<Self> {
        let path = base.join(format!("hc-protocol-test-{}", uuid::Uuid::new_v4()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new().mode(0o700).create(&path)?;
        }
        #[cfg(windows)]
        fs::create_dir(&path)?;
        let scratch = Self(path);
        // Do not repair ambient ACLs or turn off any production checks.
        secure_directory(scratch.path(), false)?;
        Ok(scratch)
    }
}

impl Drop for PrivateScratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(self.path());
    }
}

#[cfg(windows)]
fn known_folder(id: &windows_sys::core::GUID) -> io::Result<PathBuf> {
    use std::{ffi::OsString, os::windows::ffi::OsStringExt, ptr};
    use windows_sys::Win32::{System::Com::CoTaskMemFree, UI::Shell::SHGetKnownFolderPath};

    let mut raw = ptr::null_mut();
    // Query the current user's existing folder without KF_FLAG_CREATE.
    let status = unsafe { SHGetKnownFolderPath(id, 0, ptr::null_mut(), &mut raw) };
    let result = if status < 0 || raw.is_null() {
        Err(io::Error::other(format!(
            "SHGetKnownFolderPath failed: {status:#010x}"
        )))
    } else {
        // On success Windows returns a NUL-terminated UTF-16 path.
        let path = unsafe {
            let mut len = 0;
            while *raw.add(len) != 0 {
                len += 1;
            }
            OsString::from_wide(std::slice::from_raw_parts(raw, len))
        };
        Ok(PathBuf::from(path))
    };
    unsafe { CoTaskMemFree(raw.cast()) };
    result
}
