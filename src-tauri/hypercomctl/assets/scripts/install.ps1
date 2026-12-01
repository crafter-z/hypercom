param(
    [string]$SkillDir = (Join-Path $HOME ".agents\skills"),
    [switch]$SkipSkill,
    [switch]$SkipPath
)

$ErrorActionPreference = "Stop"

$KitRoot = Split-Path -Parent $PSScriptRoot
$BinSource = Join-Path $KitRoot "bin\hypercomctl.exe"
$InstallBinDir = Join-Path $env:LOCALAPPDATA "HyperCom\bin"
$TargetExe = $null

if (Test-Path $BinSource) {
    New-Item -ItemType Directory -Force -Path $InstallBinDir | Out-Null
    $TargetExe = Join-Path $InstallBinDir "hypercomctl.exe"
    Copy-Item -Force -Path $BinSource -Destination $TargetExe
    Write-Host "Installed hypercomctl.exe to $TargetExe"
} else {
    $Found = Get-Command hypercomctl -ErrorAction SilentlyContinue
    if ($Found) {
        $TargetExe = $Found.Source
    }
}

if (-not $SkipPath) {
    if ($TargetExe) {
        $DirToAdd = Split-Path -Parent $TargetExe
        & $TargetExe env-path add --dir $DirToAdd
    } else {
        Write-Warning "hypercomctl.exe not found in kit bin/ or PATH; skipping env-path registration."
    }
}

$SkillSource = Join-Path $KitRoot "skills\hypercom-serial"
if (-not $SkipSkill -and (Test-Path $SkillSource)) {
    $SkillDest = Join-Path $SkillDir "hypercom-serial"
    New-Item -ItemType Directory -Force -Path $SkillDir | Out-Null
    if (Test-Path $SkillDest) {
        Remove-Item -Recurse -Force $SkillDest
    }
    Copy-Item -Recurse -Force -Path $SkillSource -Destination $SkillDest
    Write-Host "Installed hypercom-serial skill to $SkillDest"
}

if ($TargetExe) {
    Write-Host ""
    Write-Host "Running hypercomctl doctor..."
    & $TargetExe doctor
}
