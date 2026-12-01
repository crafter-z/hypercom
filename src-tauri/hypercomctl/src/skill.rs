use crate::{
    args::{Format, McpClient, Target},
    env_path, write_json, Failure,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
};

pub const SKILL_MD: &str = include_str!("../assets/SKILL.md");
pub const REF_CLI_MD: &str = include_str!("../assets/references/cli-reference.md");
pub const REF_MCP_MD: &str = include_str!("../assets/references/mcp-tools.md");
pub const REF_WORKFLOWS_MD: &str = include_str!("../assets/references/workflows.md");
pub const SCRIPT_INSTALL_PS1: &str = include_str!("../assets/scripts/install.ps1");
pub const SCRIPT_INSTALL_SH: &str = include_str!("../assets/scripts/install.sh");
pub const README_TEMPLATE: &str = include_str!("../assets/README.md");

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpConfigOutput {
    pub client: String,
    pub format: String,
    pub command: String,
    pub args: Vec<String>,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config: Option<Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillExportOutput {
    pub output_dir: String,
    pub include_bin: bool,
    pub abs_path: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binary_path: Option<String>,
    pub files: Vec<String>,
}

pub fn build_mcp_command_and_args(
    abs_path: bool,
    explicit_target: Option<&Target>,
) -> Result<(String, Vec<String>), Failure> {
    let command = if abs_path {
        env_path::current_exe_path()?.display().to_string()
    } else {
        "hypercomctl".to_owned()
    };

    let mut args = Vec::new();
    match explicit_target {
        Some(Target::Local(host)) => {
            args.push("--host".to_owned());
            args.push(host.clone());
        }
        Some(Target::Profile(profile)) => {
            args.push("--profile".to_owned());
            args.push(profile.clone());
        }
        None => {}
    }
    args.push("mcp".to_owned());
    Ok((command, args))
}

pub fn render_mcp_config(
    client: McpClient,
    abs_path: bool,
    explicit_target: Option<&Target>,
) -> Result<McpConfigOutput, Failure> {
    let (command, args) = build_mcp_command_and_args(abs_path, explicit_target)?;
    render_mcp_config_with_command(client, command, args)
}

pub fn render_mcp_config_with_command(
    client: McpClient,
    command: String,
    args: Vec<String>,
) -> Result<McpConfigOutput, Failure> {
    match client {
        McpClient::Generic | McpClient::Cursor | McpClient::Claude | McpClient::Antigravity => {
            let config = json!({
                "mcpServers": {
                    "hypercom": {
                        "command": command,
                        "args": args,
                    }
                }
            });
            let content = serde_json::to_string_pretty(&config)?;
            Ok(McpConfigOutput {
                client: client.as_str().to_owned(),
                format: "json".to_owned(),
                command,
                args,
                content,
                config: Some(config),
            })
        }
        McpClient::Codex => {
            let escaped_cmd = escape_toml_basic_string(&command);
            let escaped_args: Vec<String> = args
                .iter()
                .map(|a| format!("\"{}\"", escape_toml_basic_string(a)))
                .collect();
            let content = format!(
                "[mcp_servers.hypercom]\ncommand = \"{escaped_cmd}\"\nargs = [{}]",
                escaped_args.join(", ")
            );
            Ok(McpConfigOutput {
                client: client.as_str().to_owned(),
                format: "toml".to_owned(),
                command,
                args,
                content,
                config: None,
            })
        }
    }
}

fn escape_toml_basic_string(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out
}

pub fn execute_mcp_config(
    client: McpClient,
    abs_path: bool,
    explicit_target: Option<&Target>,
    format: Format,
    out: &mut impl Write,
) -> Result<(), Failure> {
    let rendered = render_mcp_config(client, abs_path, explicit_target)?;
    if format != Format::Text {
        write_json(out, &serde_json::to_value(&rendered)?)?;
    } else {
        writeln!(out, "{}", rendered.content)?;
        out.flush()?;
    }
    Ok(())
}

pub fn execute_skill_export(
    dir: &str,
    include_bin: bool,
    abs_path: bool,
    explicit_target: Option<&Target>,
    format: Format,
    out: &mut impl Write,
) -> Result<(), Failure> {
    let root = Path::new(dir);
    let (command, args) = build_mcp_command_and_args(abs_path, explicit_target)?;
    let env_snapshot = build_env_snapshot_text();
    let exported = export_kit_to_dir(root, include_bin, abs_path, &command, &args, &env_snapshot)?;

    if format != Format::Text {
        write_json(out, &serde_json::to_value(&exported)?)?;
    } else {
        writeln!(out, "Exported HyperCom kit to {}", exported.output_dir)?;
        if let Some(bin) = &exported.binary_path {
            writeln!(out, "binary: {bin}")?;
        }
        writeln!(out, "files ({}):", exported.files.len())?;
        for f in &exported.files {
            writeln!(out, "  {f}")?;
        }
        out.flush()?;
    }
    Ok(())
}

fn build_env_snapshot_text() -> String {
    let mut lines = Vec::new();
    match env_path::probe_status(None) {
        Ok(report) => {
            lines.push(format!("executable: {}", report.target_bin));
            lines.push(format!("userPathConfigured: {}", report.configured));
            lines.push(format!("inProcessPath: {}", report.in_process_path));
            if let Some(resolved) = report.resolved_in_path {
                lines.push(format!("resolvedInPath: {resolved}"));
            }
            if let Some(detail) = report.detail {
                lines.push(format!("note: {detail}"));
            }
        }
        Err(err) => {
            lines.push(format!("envProbeError: {}: {}", err.code, err.message));
        }
    }
    lines.join("\n")
}

pub fn export_kit_to_dir(
    root: &Path,
    include_bin: bool,
    abs_path: bool,
    mcp_command: &str,
    mcp_args: &[String],
    env_snapshot: &str,
) -> Result<SkillExportOutput, Failure> {
    let mut files = Vec::new();

    let static_files: [(&str, &str, bool); 7] = [
        ("skills/hypercom-serial/SKILL.md", SKILL_MD, false),
        (
            "skills/hypercom-serial/references/cli-reference.md",
            REF_CLI_MD,
            false,
        ),
        (
            "skills/hypercom-serial/references/mcp-tools.md",
            REF_MCP_MD,
            false,
        ),
        (
            "skills/hypercom-serial/references/workflows.md",
            REF_WORKFLOWS_MD,
            false,
        ),
        ("scripts/install.ps1", SCRIPT_INSTALL_PS1, false),
        ("scripts/install.sh", SCRIPT_INSTALL_SH, true),
        ("README.md", "", false),
    ];

    let platform = format!("{}/{}", env::consts::OS, env::consts::ARCH);
    let full_mcp_cmd = format!("{mcp_command} {}", mcp_args.join(" "));
    let readme_rendered = README_TEMPLATE
        .replace("{{VERSION}}", env!("CARGO_PKG_VERSION"))
        .replace("{{PLATFORM}}", &platform)
        .replace("{{MCP_COMMAND}}", &full_mcp_cmd)
        .replace("{{ENV_SNAPSHOT}}", env_snapshot);

    for (rel, body, executable) in static_files {
        let content = if rel == "README.md" {
            readme_rendered.as_str()
        } else {
            body
        };
        write_kit_file(&root.join(rel), content.as_bytes(), executable)?;
        files.push(rel.to_owned());
    }

    let clients = [
        (McpClient::Generic, "mcp-configs/generic.json"),
        (McpClient::Cursor, "mcp-configs/cursor.json"),
        (McpClient::Claude, "mcp-configs/claude.json"),
        (McpClient::Antigravity, "mcp-configs/antigravity.json"),
        (McpClient::Codex, "mcp-configs/codex.toml"),
    ];
    for (client, rel) in clients {
        let rendered = render_mcp_config_with_command(
            client,
            mcp_command.to_owned(),
            mcp_args.to_vec(),
        )?;
        let mut content = rendered.content;
        content.push('\n');
        write_kit_file(&root.join(rel), content.as_bytes(), false)?;
        files.push(rel.to_owned());
    }

    let binary_path = if include_bin {
        let src_exe = env_path::current_exe_path()?;
        let bin_name = if cfg!(windows) {
            "hypercomctl.exe"
        } else {
            "hypercomctl"
        };
        let rel = format!("bin/{bin_name}");
        let dest = root.join(&rel);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|err| {
                Failure::new(
                    "output_error",
                    format!("cannot create {}: {err}", parent.display()),
                )
            })?;
        }
        fs::copy(&src_exe, &dest).map_err(|err| {
            Failure::new(
                "output_error",
                format!(
                    "cannot copy {} to {}: {err}",
                    src_exe.display(),
                    dest.display()
                ),
            )
        })?;
        set_executable_if_unix(&dest)?;
        files.push(rel);
        Some(dest.display().to_string())
    } else {
        None
    };

    let canonical_root: PathBuf = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    Ok(SkillExportOutput {
        output_dir: canonical_root.display().to_string(),
        include_bin,
        abs_path,
        binary_path,
        files,
    })
}

fn write_kit_file(path: &Path, bytes: &[u8], executable: bool) -> Result<(), Failure> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| {
            Failure::new(
                "output_error",
                format!("cannot create {}: {err}", parent.display()),
            )
        })?;
    }
    fs::write(path, bytes).map_err(|err| {
        Failure::new(
            "output_error",
            format!("cannot write {}: {err}", path.display()),
        )
    })?;
    if executable {
        set_executable_if_unix(path)?;
    }
    Ok(())
}

#[cfg(unix)]
fn set_executable_if_unix(path: &Path) -> Result<(), Failure> {
    use std::os::unix::fs::PermissionsExt;
    let mut perms = fs::metadata(path)
        .map_err(|err| Failure::new("output_error", err.to_string()))?
        .permissions();
    perms.set_mode(0o755);
    fs::set_permissions(path, perms)
        .map_err(|err| Failure::new("output_error", err.to_string()))?;
    Ok(())
}

#[cfg(not(unix))]
fn set_executable_if_unix(_path: &Path) -> Result<(), Failure> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::Scratch;

    #[test]
    fn renders_mcp_configs_for_all_clients_and_preserves_explicit_target() {
        let generic = render_mcp_config_with_command(
            McpClient::Generic,
            "hypercomctl".into(),
            vec!["mcp".into()],
        )
        .unwrap();
        let parsed: Value = serde_json::from_str(&generic.content).unwrap();
        assert_eq!(parsed["mcpServers"]["hypercom"]["command"], "hypercomctl");
        assert_eq!(parsed["mcpServers"]["hypercom"]["args"], json!(["mcp"]));

        let codex = render_mcp_config_with_command(
            McpClient::Codex,
            r"C:\Program Files\HyperCom\hypercomctl.exe".into(),
            vec!["--profile".into(), "lab-a".into(), "mcp".into()],
        )
        .unwrap();
        assert_eq!(codex.format, "toml");
        assert!(codex.content.contains("[mcp_servers.hypercom]"));
        assert!(codex
            .content
            .contains(r#"command = "C:\\Program Files\\HyperCom\\hypercomctl.exe""#));
        assert!(codex
            .content
            .contains(r#"args = ["--profile", "lab-a", "mcp"]"#));

        let with_host =
            render_mcp_config(McpClient::Cursor, false, Some(&Target::Local("bench".into())))
                .unwrap();
        assert_eq!(with_host.args, vec!["--host", "bench", "mcp"]);

        let no_explicit = render_mcp_config(McpClient::Claude, false, None).unwrap();
        assert_eq!(no_explicit.args, vec!["mcp"]);
    }

    #[test]
    fn exports_complete_kit_structure_with_substituted_readme() {
        let scratch = Scratch::new();
        let out_dir = scratch.path().join("kit");
        let summary = export_kit_to_dir(
            &out_dir,
            true,
            false,
            "hypercomctl",
            &["mcp".into()],
            "executable: test",
        )
        .unwrap();

        assert!(summary.include_bin);
        assert!(summary.binary_path.is_some());
        assert!(out_dir.join("skills/hypercom-serial/SKILL.md").is_file());
        assert!(out_dir
            .join("skills/hypercom-serial/references/cli-reference.md")
            .is_file());
        assert!(out_dir
            .join("skills/hypercom-serial/references/mcp-tools.md")
            .is_file());
        assert!(out_dir
            .join("skills/hypercom-serial/references/workflows.md")
            .is_file());
        assert!(out_dir.join("mcp-configs/generic.json").is_file());
        assert!(out_dir.join("mcp-configs/cursor.json").is_file());
        assert!(out_dir.join("mcp-configs/claude.json").is_file());
        assert!(out_dir.join("mcp-configs/antigravity.json").is_file());
        assert!(out_dir.join("mcp-configs/codex.toml").is_file());
        assert!(out_dir.join("scripts/install.ps1").is_file());
        assert!(out_dir.join("scripts/install.sh").is_file());

        let readme = fs::read_to_string(out_dir.join("README.md")).unwrap();
        assert!(!readme.contains("{{VERSION}}"));
        assert!(!readme.contains("{{PLATFORM}}"));
        assert!(!readme.contains("{{MCP_COMMAND}}"));
        assert!(!readme.contains("{{ENV_SNAPSHOT}}"));
        assert!(readme.contains("hypercomctl mcp"));
        assert!(readme.contains("executable: test"));

        let bin_name = if cfg!(windows) {
            "hypercomctl.exe"
        } else {
            "hypercomctl"
        };
        assert!(out_dir.join("bin").join(bin_name).is_file());
    }
}
