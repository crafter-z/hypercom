use std::{
    env, fs, io,
    path::{Path, PathBuf},
};

pub(crate) struct Scratch(PathBuf);

impl Scratch {
    pub(crate) fn new() -> Self {
        Self::try_new().expect("create CLI test directory")
    }

    pub(crate) fn path(&self) -> &Path {
        &self.0
    }

    fn try_new() -> io::Result<Self> {
        match Self::create_under(&env::temp_dir()) {
            #[cfg(windows)]
            Err(temp_error) if temp_error.kind() == io::ErrorKind::PermissionDenied => {
                // Test binaries built in a low-integrity checkout cannot write
                // to ordinary %TEMP%. This data is not a credential; keep it in
                // the Cargo output tree alongside the test executable instead.
                let exe = env::current_exe()?;
                let output = exe
                    .parent()
                    .ok_or_else(|| io::Error::other("test executable has no parent directory"))?;
                Self::create_under(output).map_err(|output_error| {
                    io::Error::new(
                        output_error.kind(),
                        format!("system temp: {temp_error}; Cargo test output: {output_error}"),
                    )
                })
            }
            result => result,
        }
    }

    fn create_under(base: &Path) -> io::Result<Self> {
        let path = base.join(format!("hc-cli-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&path)?;
        Ok(Self(path))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(self.path());
    }
}
