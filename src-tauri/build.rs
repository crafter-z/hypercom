use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
};

fn ensure_hypercomctl_sidecar() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let target = env::var("TARGET").expect("TARGET");
    let host = env::var("HOST").unwrap_or_else(|_| target.clone());
    let profile = env::var("PROFILE").unwrap_or_else(|_| "debug".to_string());
    let is_windows = target.contains("windows");
    let exe_suffix = if is_windows { ".exe" } else { "" };

    let sidecar_name = format!("hypercomctl-{target}{exe_suffix}");
    println!("cargo:rerun-if-changed=binaries/{sidecar_name}");

    let binaries_dir = manifest_dir.join("binaries");
    let sidecar_path = binaries_dir.join(&sidecar_name);
    if sidecar_path.exists() {
        return;
    }

    let hypercomctl_dir = manifest_dir.join("hypercomctl");
    let hypercomctl_manifest = hypercomctl_dir.join("Cargo.toml");
    let hypercomctl_target_dir = hypercomctl_dir.join("target");
    let is_release = profile == "release";
    let profile_dir = if is_release { "release" } else { "debug" };
    let cross_target = target != host;

    let cargo = env::var("CARGO").unwrap_or_else(|_| "cargo".to_string());
    let mut cmd = Command::new(&cargo);
    cmd.arg("build")
        .arg("--manifest-path")
        .arg(&hypercomctl_manifest)
        .arg("--target-dir")
        .arg(&hypercomctl_target_dir);
    if is_release {
        cmd.arg("--release");
    }
    if cross_target {
        cmd.arg("--target").arg(&target);
    }

    let status = cmd
        .status()
        .unwrap_or_else(|err| panic!("failed to invoke cargo for hypercomctl sidecar: {err}"));
    assert!(
        status.success(),
        "failed to build hypercomctl sidecar (exit status: {status})"
    );

    let built_dir = if cross_target {
        hypercomctl_target_dir.join(&target).join(profile_dir)
    } else {
        hypercomctl_target_dir.join(profile_dir)
    };
    let built_bin = built_dir.join(format!("hypercomctl{exe_suffix}"));
    copy_sidecar(&built_bin, &sidecar_path);
}

fn copy_sidecar(src: &Path, dst: &Path) {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)
            .unwrap_or_else(|err| panic!("failed to create {}: {err}", parent.display()));
    }
    fs::copy(src, dst).unwrap_or_else(|err| {
        panic!(
            "failed to copy hypercomctl sidecar from {} to {}: {err}",
            src.display(),
            dst.display()
        )
    });
}

fn main() {
    ensure_hypercomctl_sidecar();
    tauri_build::build()
}
