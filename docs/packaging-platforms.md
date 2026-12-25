# Packaging: update policy and per-platform verification

> **Read this when** changing the update feed, the Ubuntu .deb build and desktop integration, AppImage/Wayland/GPU posture, Windows verification, ad-hoc packages, or the release-sharing network gates.

**Sections**
- [Update policy](#update-policy)
- [The Ubuntu (.deb) package](#the-ubuntu-deb-package)
- [Verifying a deb before shipping](#verifying-a-deb-before-shipping)
- [Verifying a Windows build (host prerequisites)](#verifying-a-windows-build-host-prerequisites)
- [Sharing network gates](#sharing-network-gates)

Part of the [packaging and releases](packaging.md). Icons, the artifact matrix, build output directories, the local pipeline and disk hygiene live in [the packaging contract](packaging.md).

## Update policy

The two update paths get their release feed differently, because only one of
them ships with the repository's own metadata:

- **Packaged auto-updater (`src/main/auto-updater.ts`)** uses the feed
  electron-builder bakes into `resources/app-update.yml` (written from
  `build.publish` by `PublishManager.onAfterPack`). That file *is* the
  packaged default — `AppUpdater.loadUpdateConfig` reads it when no feed URL
  is set — so a packaged build self-updates with zero user environment. The
  old behaviour (requiring `FINEVIBE_RELEASE_REPO`) left every packaged build
  without an updater, which matters because a Finder/Dock launch carries no
  shell environment at all; `bin/finevibe.js` now execs the app bundle
  directly, so a launch from a terminal still carries the override. Set,
  `FINEVIBE_RELEASE_REPO` OVERRIDES the baked feed; a value that is not
  `owner/repo` disables auto-update instead of being silently ignored.
- **npm launcher (`bin/finevibe.js`)** has no baked feed: `FINEVIBE_RELEASE_REPO`
  is required; unset/malformed refuses the download (P1-7 fork policy).

Fork identity stays fail-closed either way: `initAutoUpdater` compares the
baked feed against its fork constant (`FORK_RELEASE_REPO`, pinned to
`build.publish` by `src/main/auto-updater.test.ts`) and disables itself with a
warning when they differ, so foreign `resources/` bytes never feed a fork
install.

Those gates also cover the manual path. The About section always renders its
"Check for updates" button, so `checkForUpdates()` reads the state
`initAutoUpdater` decided at startup: when the updater is off (deb install,
portable `.exe`, foreign or unreadable baked feed, malformed override) it
returns `{ disabled: <reason> }` without touching `autoUpdater`, the
`update:checkNow` channel carries that value, and the pane shows the reason
instead of a false "Update available"/"Update failed".

Per target:

- **NSIS Setup (Windows) and dmg/zip (macOS):** electron-updater checks the
  feed's `latest.yml` / `latest-mac.yml` and installs on quit.
- **AppImage (Linux):** the one self-updating linux artifact. The linux
  channel file holds a single installer (`Provider.getChannelFilePrefix` →
  `latest-linux.yml`), and it describes the AppImage — the same asset the npm
  launcher installs. `build.deb.publish: null` is what keeps it that way:
  without it the deb leg writes the same filename last and the AppImage entry
  disappears, which makes `AppImageUpdater`'s `findFile(…, "AppImage")`
  return undefined and every 4 h check end in `update:error`.
- **deb (Linux):** excluded from the feed and from auto-update.
  `build.deb.publish: null` stops the deb leg writing `latest-linux.yml`, and
  `initAutoUpdater` skips initialization when `resources/package-type` is
  `deb` (the marker `FpmTarget` writes, and the file electron-updater uses to
  pick `DebUpdater`) — a deb install has no feed entry to install, so
  `DebUpdater` would only error. Update a deb through apt/your package repo
  (or a manual `sudo apt install ./FineVibe-<new>-linux-amd64.deb`).
  Note `publish: null` also means `--publish always` would skip uploading the
  `.deb` itself; the release workflow builds `--publish never` and uploads
  every artifact from `out/` in one job, which is unaffected.
- **portable `.exe` (Windows):** excluded from auto-update.
  electron-updater does not support the portable target — an "update" would
  download the NSIS setup and clobber the portable layout — so
  `initAutoUpdater` skips initialization when `PORTABLE_EXECUTABLE_DIR` is
  set. Portable installs update through the launcher/npm package path
  (`npx finevibe`).

## The Ubuntu (.deb) package

A deb can only be built on Linux. `postinstall` runs
`electron-builder install-app-deps`, which compiles `node-pty` from source for
the target Electron ABI (`node-pty` ships no linux prebuilds, only
darwin/win32) and resolves `better-sqlite3` against Electron's ABI
(prebuilds exist per-ABI on its GitHub releases). A Windows/macOS machine can
run `electron-builder --linux deb` and produce a syntactically valid deb, but
it would pack host-platform `.node` binaries that crash on Ubuntu — CI
builds are the only supported path.

Native modules are auto-unpacked from the asar (`*.node` detection plus the
explicit `asarUnpack` for `better-sqlite3`), so they load as real files under
`/opt/FineVibe/resources/app.asar.unpacked/`.

Installed layout (generated by electron-builder's deb target):

- `/opt/FineVibe/` — app files; `/usr/bin/finevibe` via `update-alternatives`
- `/usr/share/applications/finevibe.desktop`, hicolor icons
- apt `Depends` on the standard Electron runtime set (libgtk-3-0, libnss3, …),
  plus `libgbm1` and `libasound2t64 | libasound2`, which electron-builder's own
  list lacks and the binary cannot start without

Install on Ubuntu:

```bash
sudo apt install ./FineVibe-<version>-linux-amd64.deb
```

### Linux desktop integration

The deb installs the files a desktop environment needs for menu entries and
dock icons:

- `/usr/share/applications/finevibe.desktop` — `Icon=finevibe`,
  `StartupWMClass=FineVibe`
- `/usr/share/icons/hicolor/<size>/apps/finevibe.png`

Linux has no in-file exe icon (unlike the Windows `.exe` version/icon
resources described under the Windows sections), so the
npm-launcher/AppImage path gets its integration from `bin/finevibe.js`'s
post-install step: it extracts the embedded desktop entry and hicolor icons
into `$XDG_DATA_HOME` (`~/.local/share/applications/finevibe.desktop`, with
the icon entries rewritten to the installed AppImage path), giving the
launcher the same menu/dock identity as the deb. Wayland docks ignore the
`BrowserWindow` icon and match a running window to its `.desktop` file via
`StartupWMClass=FineVibe`, so that value must stay in sync with the app's
`WM_CLASS`.

### AppImage launch posture

The AppImage starts by itself on a stock Ubuntu 24.04 or later, from a file
manager, a terminal or the updater's restart. Two settings in `package.json`
make that work:

- `build.toolsets.appimage` picks the statically linked runtime. The default
  one `dlopen`s `libfuse.so.2`, which Ubuntu no longer installs, and dies
  before any window appears. The static runtime mounts through the system's
  `fusermount3`; without FUSE at all (a container), start the file with
  `APPIMAGE_EXTRACT_AND_RUN=1`.
- `build.linux.extraFiles` ships `scripts/linux/AppRun` over the start script
  electron-builder generates. Ours adds `--no-sandbox` only where Chromium
  cannot create a user namespace: a file inside an AppImage can never be
  setuid, so on Ubuntu 24.04 and later, which restrict namespaces, the app
  aborts without the flag. Everywhere else the sandbox stays on. It also sets
  no environment variable apart from `APPDIR` and `LD_LIBRARY_PATH`.

`src/main/platform.ts` (`stripAppImageEnv`) takes those variables, and the ones
the runtime sets, out of the app's environment at startup, so a terminal, a
CLI or git started from the AppImage never loads its libraries.

The npm launcher still starts the AppImage with `APPIMAGE_EXTRACT_AND_RUN=1`
(works with and without FUSE, costs a temp copy per launch) and writes the same
`env` prefix into the installed `.desktop` entry.
`FINEVIBE_APPIMAGE_MOUNT=1` on a host with `/dev/fuse` mounts it instead. Only
the Exec *program* is replaced there: the embedded entry's arguments, including
its `--no-sandbox`, carry over. The `.deb` is a plain installed tree with a
setuid `chrome-sandbox` or an AppArmor profile, and needs none of this.

`scripts/linux/start-check.sh <command>` starts a packaged build on a virtual
display and fails when no window loads. The release workflow runs it on the
installed deb and the AppImage (job `start-linux`, two Ubuntu versions), the
Ubuntu package workflow on the deb. Build on Ubuntu 24.04 or older: the AppImage
tools of electron-builder fail on 26.04.

### Wayland posture (XWayland)

The app ships no `--ozone-platform-hint` / `ELECTRON_OZONE_PLATFORM_HINT`, so
under a Wayland session Electron runs on XWayland. This is an intentional,
documented posture: the Linux surface (drag & drop via Chromium's X11
`XDND`, clipboard, IME) is verified on XWayland, and switching to native
Wayland would move all of it onto the Wayland protocols at once — including
the areas where Electron cannot offer feature parity (window focus from
notification clicks hits focus-stealing prevention, global-style clipboard
behaviour, per-monitor scale handling). Known costs of staying on XWayland:
blurry terminal text under fractional scaling, and banner-click focus is
best-effort. Revisit as a deliberate, tested migration when the Ubuntu CI
matrix can run a native Wayland session; until then do not add the hint to
launcher, `.desktop` `Exec`, or spawn arguments.

### GPU escape hatch (Mesa/gfx12 desktop stalls)

On Mesa/gfx1201 boards the Electron GPU process (ANGLE → Vulkan → Mesa RADV) can
fault `[gfxhub] page fault` and stall `ring gfx_0.0.0`; GNOME shares that ring, so
kernel soft-recovery freezes the whole desktop for ~10 s. `FINEVIBE_DISABLE_GPU=1`
drops GL app-wide (`shouldDisableHardwareAcceleration` in `src/main/platform.ts`,
applied before `ready`) — on the deb that means the desktop entry:
`Exec=env FINEVIBE_DISABLE_GPU=1 /opt/FineVibe/finevibe %U` (a hand-edited
`.desktop` is rewritten on the next install/upgrade, so reapply it). Narrower
levers: `DRI_PRIME=pci-<bdf>` pins GL off the display card (keeps acceleration),
`FINEVIBE_DOM_RENDERER=1` drops only the per-pane WebGL terminal renderer. All of
them are workarounds: the real fix is kernel-side (gfx12 PTE/recovery patches, mainline
7.1/7.3, not SRU into Ubuntu's 7.0.0-42 as of 2026-10-31 — booting 7.0.0-42 does
already drop the 6.14 `svm_range_restore_work` retry loop). Windows/macOS ignore the
flag; the fault path is Mesa-specific and those platforms are UNVERIFIED-RUNTIME.

### Ad-hoc packages without a release

[`package-ubuntu.yml`](../.github/workflows/package-ubuntu.yml)
(`workflow_dispatch`) builds a deb from any branch and uploads it as the
`finevibe-deb-x64` artifact — for testing installers between releases. It
mirrors `build-linux` minus tag/publish and verifies the package with
`dpkg-deb --info/--contents`, asserting the native binaries are unpacked and
the desktop-integration files (`.desktop` entry + hicolor icons) are present.

## Verifying a deb before shipping

```bash
dpkg-deb --info FineVibe-*.deb        # metadata: version, arch, Depends
dpkg-deb --contents FineVibe-*.deb | grep -E 'pty\.node|better_sqlite3'
dpkg-deb --contents FineVibe-*.deb | grep 'usr/share/applications/finevibe.desktop'
dpkg-deb --contents FineVibe-*.deb | grep 'usr/share/icons/hicolor'
file opt/FineVibe/resources/app.asar.unpacked/node_modules/node-pty/build/Release/pty.node
# must report: ELF 64-bit LSB shared object
```

`finevibe --version` core-dumps over headless SSH (Electron needs a display);
the definitive smoke test is launching from the desktop session and opening a
terminal (PTY) session.

## Verifying a Windows build (host prerequisites)

The native-module step described under the deb section runs on whatever host performs
the build: `postinstall` → `electron-builder install-app-deps` compiles `node-pty`
against the target Electron ABI. On Windows that requires the platform native
toolchain, so a release verification started on a plain developer box can stop before
it produces an artifact:

| Requirement | Why | Observed failure without it |
|---|---|---|
| Visual C++ build toolchain (detected through `vswhere`) | node-pty's native rebuild for the Electron ABI; Python + node-gyp alone are not enough | `electron-builder --dir` fails at the node-pty rebuild — `vswhere` not found on the host |
| Symlink privilege (Windows Developer Mode, or an elevated shell) | electron-builder extracts `winCodeSign` through symlinks | with the native rebuild skipped (`npmRebuild=false`), `electron-builder --dir` fails extracting `winCodeSign` |

Both were observed on 2026-10-21 on a plain Windows 10.0.26300 host during the
2026-10-19/20 audit program's packaged-smoke attempt, which was recorded BLOCKED rather
than failed: an environment gap, not an app defect — the same tree had produced the
previously packaged app on the packaging machine. Run `npm run pack` / `npm run dist`
for release
verification on a host that has both prerequisites, or on the CI `windows-2022` runner
(`build-windows` in `release.yml`); read a toolchain or symlink error on a bare box as a
host problem, never as a regression in the tree under test.

### Icon-stamped Windows builds without Developer Mode

On a host with neither the C++ toolchain nor symlink privilege,
`npm run dist:win:local` produces a full installer whose app exe carries the
FineVibe identity: the electron-builder dir phase runs with both host-workaround
flags, `scripts/edit-win-exe.mjs` then stamps the icon and version resources into
`out/win-unpacked/FineVibe.exe` using the `rcedit` npm package (the rcedit
binary ships inside the package, so no `winCodeSign` 7z extraction and no
symlink privilege are needed), and electron-builder repacks the stamped
directory with `--prepackaged out/win-unpacked` into the NSIS Setup and the zip.
`VersionInfo` of `FineVibe.exe` then reports `ProductName=FineVibe` with a
4-part `FileVersion`, and the file icon is the FineVibe tile. The Setup.exe's
own installer stub carries the FineVibe icon too, not the default NSIS one:
app-builder-lib's `NsisTarget` sets `MUI_ICON`/`MUI_UNICON` from
`build/icon.ico` at makensis time, so the 32-bit PE32 stub embeds the full
9-image icon group (16–256px; measured on `out/FineVibe-Setup-0.3.9-dev.exe`
— 32px entry opaque-pixel mean RGB 56.6, the FineVibe tile, vs 73.4 for the
Electron atom) with no `winCodeSign` extraction and no symlink privilege.
The symlink/winCodeSign blockers apply only to electron-builder's own
rcedit/Authenticode pass on the app exe, never to the installer stub, and
`scripts/verify-win-exe.mjs` audits both shapes. Releases remain the CI
`windows-2022` path, which embeds every icon through the full flow. See the
[windows-packaging skill](../.claude/skills/windows-packaging/SKILL.md) for the
blocker table and verification steps.

Linux has no equivalent in-file icon for the AppImage/deb binaries; the
desktop-integration files described under
[Linux desktop integration](#linux-desktop-integration) are the Linux side of
the same identity, and `release.yml`/`package-ubuntu.yml` assert them in CI.

## Sharing network gates

P2P session sharing (`src/renderer/sharing/`) creates an `RTCPeerConnection` in
the renderer, so a packaged build depends on two OS network permissions that
only appear at runtime — nothing in the build itself grants them:

- **macOS 15 (Sequoia):** the first local-network peer connection triggers the
  TCC *Local Network* prompt (Apple TN3179). `build.mac.extendInfo` carries
  `NSLocalNetworkUsageDescription` so the prompt states the purpose; if the
  user denies it, local joins fail with a terminal ICE `failed`. Recovery:
  System Settings → Privacy & Security → Local Network → allow FineVibe.
- **Windows:** Chromium's first `RTCPeerConnection` raises a Defender Firewall
  inbound-allow prompt (electron#23756) on the first share; an app cannot
  pre-authorize it silently. *Cancel* blocks the inbound direction, so a
  peer's join never arrives and ICE ends `failed`.

`src/renderer/components/share-dialog.ts` appends the matching per-OS hint to
its status area when a share disconnects. ICE is STUN-only
(`src/renderer/sharing/webrtc-utils.ts`: Google plus a Cloudflare fallback for
networks that block Google): LAN-only shares need no STUN at all, and an
internet share behind a symmetric NAT needs a relay — a self-hosted TURN
server, which is not shipped.
