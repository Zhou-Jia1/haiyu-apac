# Rebuilding the Windows x64 package

[End-user instructions / 使用说明](START-HERE.md) · [Release downloads](https://github.com/sionmodis/haiyu-apac/releases/tag/v6.5.0) · [Contributing](../../docs/en/operations.md#contributing)

The two launchers start the same isolated preview functions as the source checkout. They never run an installer, read an AI profile, choose a user-supplied URL or schedule tasks. The desktop UI is a browser tab backed by a loopback process. For a static alternative, distribute only the standalone HTML.

## Requirements for maintainers

Use Windows x64, Git, Node.js 22.14+ (22.x), npm, uv, curl.exe and tar.exe. Build from the reviewed tag or commit in a **clean** checkout. Use a new output directory and a separate cache outside the project on a writable volume. Never build from a private workbench. Examples below use a new folder under the OS temp directory.

```powershell
$stage = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ("haiyu-" + [guid]::NewGuid()))
$release = Join-Path $stage.FullName 'artifacts'
$cache = Join-Path $stage.FullName 'downloads'
node dashboard/scripts/check-community.js
node packaging/windows/build.js $release $cache
```

Review [build.js](build.js) before running it. The builder:

1. Uses `git archive` for the exact HEAD and checks its extracted paths against [public-files.json](../../public-files.json). Locally installed dependencies and runtime output are never inputs.
2. Verifies SHA-256 digests for the [Node 22.24.0 Windows archive](https://nodejs.org/dist/v22.24.0/), [Python 3.13.17 embeddable runtime](https://www.python.org/downloads/release/python-31317/) and [better-sqlite3 12.8.0 Windows binary for Node ABI 127](https://github.com/WiseLibs/better-sqlite3/releases/tag/v12.8.0). A mismatch fails the build.
3. Installs JS production dependencies with `npm ci --omit=dev --ignore-scripts` from the lockfile. It extracts the matching SQLite add-on and performs an in-memory database check. Python wheels are hash-locked in [requirements.txt](requirements.txt); the embedded interpreter uses a restricted `python313._pth` and the shipped source tree. Source development and CI use Python 3.12 separately.
4. Produces a source ZIP, offline HTML, portable ZIP and `SHA256SUMS.txt`. The staging path is printed for inspection. Timestamps, OS tools and compression may vary: compare a download to its **published** checksum, not to an independently compressed rebuild.

## Test the artifact, not your development environment

Verify the manifest before extracting. The test below must use a **fresh copy**, not an existing account folder. Keep ports 3188 and 3191 free. The verifier intentionally writes synthetic SQLite state in the extracted copy; never publish that copy.

```powershell
$version = (Get-Content -Raw dashboard/package.json | ConvertFrom-Json).version
$check = New-Item -ItemType Directory -Path (Join-Path $stage.FullName 'clean room')
$zip = Join-Path $release "Haiyu-APAC-$version-windows-x64.zip"
tar.exe -xf $zip -C $check.FullName
$root = Join-Path $check.FullName "Haiyu-APAC-$version"
node packaging/windows/verify.js $root
```

The verifier launches both real CMD entry points with automatic browser opening disabled and no system Node/Python on the child search path. It checks a mock Bridge, denied research writes, a saved paper account and a restart. Separately open the browser UI and run a replay. Confirm there are no local data roots, profiles, credentials or machine-specific paths in the **pristine** artifacts. Keep third-party notices. Publish only the four files under the output directory after CI passes, never the cache or staging tree.

## Updating inputs

Keep the Node major, native ABI and SQLite package lock in sync. Review upstream runtime checksums before changing pins. When changing Python inputs, generate a candidate lock outside the repository and review its diff:

```powershell
uv pip compile --no-annotate --no-header --only-binary :all: --python-version 3.13 --python-platform x86_64-pc-windows-msvc --generate-hashes pyproject.toml
```

Test on a newly extracted copy. Keep the release links, versioned examples and both package manifests aligned. A source ZIP is not a portable installation.
