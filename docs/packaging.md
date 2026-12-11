# Packaging and releases

> **Read this when** changing `package.json` build config, artifact names/templates, release workflows, icons, updater behavior, Linux/Windows packaging, or anything that affects what ships and how users install it.
>
> **Key facts**
> - `package.json` `version` must stay 3-part semver; the 4th segment `${env.FB_BUILD}` belongs ONLY to the NSIS/portable `artifactName` templates — adding it to linux/win/mac templates makes every `npx finevibe` install 404 while CI stays green (`bin/finevibe.js`, `src/main/npm-launcher.test.ts`).
> - `build.mac` must have NO `artifactName` key: the npm launcher downloads electron-builder's default mac zip names, and a comment key is also fatal (electron-builder rejects extra keys); `npm-launcher.test.ts` pins this.
> - `build.mac.minimumSystemVersion` ships Electron's macOS floor and is pinned in `src/main/platform.test.ts` — an Electron major bump must revisit it.
> - Icons are generated: edit `scripts/icon-art.mjs`, run `node scripts/generate-icon.mjs && npm run icons`, and commit the regenerated master plus `build/` assets; `src/renderer/provider-icons.test.ts` fails on any missing/duplicate/malformed provider mark.
> - Distributions land in `dist/` (compiled code only) and electron-builder artifacts in `out/` (`build.directories.output`); never point CI globs or verification at the wrong tree.
> - deb must be built on Linux (node-pty compiles from source for the target ABI); a cross-built deb packs host `.node` binaries that crash on Ubuntu. Native modules auto-unpack from asar.
> - Auto-update is fail-closed: deb (`build.deb.publish: null`) and portable `.exe` are excluded; `initAutoUpdater` (`src/main/auto-updater.ts`) disables itself on a foreign baked feed, and the npm launcher requires `FINEVIBE_RELEASE_REPO`.
> - Linux posture: AppImage always extract-and-run (`APPIMAGE_EXTRACT_AND_RUN=1`, preserving `--no-sandbox` in the `.desktop` Exec), and never add an Ozone/Wayland hint — the app is intentionally on XWayland until a tested migration.

How FineVibe ships. Build configuration lives in `package.json` under `build`
(`electron-builder`); release automation lives in
[`.github/workflows/release.yml`](../.github/workflows/release.yml).

## Icons

The icon master is `assets/icon-source.png` (1024×1024, tracked), rendered by
`scripts/generate-icon.mjs` (pure Node, SDF; deterministic — reruns are
byte-identical). `npm run icons` (`scripts/build-icons.mjs`, via `png2icons`)
derives the packaged assets. Every packaging entrypoint runs it before
`electron-builder` — `pack`/`dist` locally, all three release jobs,
`package-ubuntu.yml`, and `ci.yml` — so packages are built from the master:

| Asset | Consumers |
|---|---|
| `build/icon.png` | shipped in the asar (the exact `build/icon.png` entry in `build.files`) and used as the window icon (`src/main/main.ts`; packaged location pinned by `src/main/main.test.ts`). There is no top-level `build.icon` key |
| `build/icons/<N>x<N>.png` | linux icon — the 9-size hicolor set (16–1024) that `build.linux.icon` points at as a *directory* (`scripts/build-icons.mjs`, `82cedc74`): the deb's `/usr/share/icons/hicolor/<size>/apps/finevibe.png`, the `.desktop` `Icon=`, and the icons the npm launcher installs into `$XDG_DATA_HOME/icons/hicolor` from the AppImage extract |
| `build/icon.icns` | macOS (`build.mac.icon`) |
| `build/icon.ico` | Windows (`build.win.icon`, 16–256px sizes; also `win:stamp`'s rcedit icon and the NSIS `MUI_ICON`) |
| `build/installerHeader.bmp` | NSIS assisted-wizard header strip, 150×57 (`MUI_HEADERIMAGE_BITMAP`) |
| `build/installerSidebar.bmp` | NSIS welcome/finish page bitmap, 164×314 (`MUI_WELCOMEFINISHPAGE_BITMAP`) |

The art math (palette, SDF primitives, glyph geometry, PNG encoder) lives in
`scripts/icon-art.mjs`, shared by the master generator and the wizard bitmaps.
After changing the icon design, edit `scripts/icon-art.mjs`, run
`node scripts/generate-icon.mjs && npm run icons`, and commit the regenerated
master and `build/` assets.

Beyond the packaged installers, the same asset tree feeds:

- **Renderer favicon** — `scripts/copy-assets.js:47` copies
  `build/icon.png` into the renderer dist; `src/renderer/index.html:27`
  links it as `rel="icon"`.
- **Windows app exe stamp** — `scripts/edit-win-exe.mjs` writes
  `build/icon.ico` + version resources into
  `out/win-unpacked/FineVibe.exe` via the `rcedit` npm package (see
  [Icon-stamped Windows builds without Developer Mode](#icon-stamped-windows-builds-without-developer-mode)).
- **Local guard** — `scripts/verify-win-exe.mjs` (`npm run win:verify`,
  run inside `npm run dist:win:local`) parses the PE resources directly:
  it accepts both the PE32+ app exe (4-part numeric `FileVersion` +
  `OriginalFilename=FineVibe.exe`) and the 32-bit PE32 NSIS Setup stub
  (its `FileVersion` must carry the app version core from
  `package.json`). `npm run win:verify:native` runs the same script against
  the `out/win-unpacked` directory and audits the packed native modules
  instead (row 74): the packed `better_sqlite3.node` register symbol must
  carry the `NODE_MODULE_VERSION` that `@electron/rebuild` recorded in
  `node_modules/better-sqlite3/build/Release/.forge-meta`, and node-pty's
  `win32-*` prebuilds must be intact. Without it the local chain ships a
  Node-ABI binding green — `--config.npmRebuild=false` skips the rebuild and
  `postinstall` swallows `install-app-deps` failures.
- **CI guard** — `release.yml`'s `build-windows` job runs the
  "Verify Windows exe icon + version resources" step
  (`.github/workflows/release.yml:549`): it renders the built exe's
  embedded 32px icon and fails if it matches the default Electron icon,
  then asserts `ProductName` and the `FileVersion` shape.
- **macOS bundle icon** — `release.yml`'s `build` job compares
  `build/icon.icns` byte-for-byte against the `.icns` inside
  `out/mac{,-arm64}/FineVibe.app/Contents/Resources` (electron-builder
  copies it verbatim), so a bundle shipping without the master fails CI.
- **NSIS wizard art** — with `nsis.oneClick: false` the visible installer UI
  is the assisted wizard, and app-builder-lib reads its art from
  `build/installerHeader.bmp` (150×57) + `build/installerSidebar.bmp`
  (164×314) by filename (`NsisTarget.configureDefines`, non-oneClick
  branch): `installerHeaderIcon.ico` is used only in the oneClick branch, so
  it is not shipped. makensis fails on any other pixel size; both files are
  rendered by `npm run icons` from the same art as the master. Measured
  effect on the artifact: the Setup carries ~18.7 KB more (LZMA-compressed
  art) with the bitmaps present than with them moved out of `build/`.

### Provider marks

Session tabs and board cards resolve provider art by id at runtime:
`src/renderer/components/board/board-card.ts:38` and
`src/renderer/components/tab-bar/tab-list.ts:121` request
`assets/providers/<providerId>.png` — one PNG per `ProviderId`
(`src/shared/types.ts:11`: claude, codex, copilot, gemini, pi, omp,
pi-bolt). `scripts/copy-assets.js:50-53` copies
`src/renderer/assets/providers/` verbatim into the package, and the marks
draw at 14×14 (`.tab-provider-icon`, `src/renderer/styles/tabs.css:540`).

`scripts/generate-provider-icons.mjs` (pure Node, deterministic — reruns
are byte-identical) renders the marks that are not checked-in brand art.
`pi-bolt.png` is generated from the vendored upstream logo
`src/renderer/assets/providers/pi-bolt.svg` — `docs/images/logo.svg` from
[Pi-Bolt](https://github.com/opensec-git/Pi-Bolt) (MIT, © 2025 Mario
Zechner / © 2026 OpenSec, sha256
`ccbb953e8f8c3ef9fc773463f5221458d2dc9746eae60e2b7634071f649e22f1`); the
generator parses the SVG's `<polygon fill= points=…>` shapes, so an
upstream logo change needs only a re-vendor of the SVG plus a rerun of the
generator.

`src/renderer/provider-icons.test.ts` gates the directory: the suite
fails if a `ProviderId` has no icon asset, an icon is trivial or
malformed (non-square, <32px, <96 bytes), two providers share
byte-identical icon bytes (the defect that first shipped `pi-bolt.png` as
a copy of `pi.png`), a `.png` in the directory is owned by no provider id,
or the registry and the `ProviderId` union disagree.

## Artifact matrix

Each release (`release.yml`, `workflow_dispatch` with a version bump) builds on
its native runner and publishes to GitHub Releases:

| Job | Runner | Targets | Arch |
|---|---|---|---|
| `build` | macos-latest | `dmg`, `zip` (signed + notarized) | arm64 + x64 |
| `build-linux` | ubuntu-latest | `AppImage`, `deb` | x64 |
| `build-windows` | windows-2022 | NSIS Setup `.exe`, portable `.exe`, `zip` | x64 |

Artifact names come from the `build.*.artifactName` templates: `build.linux`
(`FineVibe-<version>-linux-amd64.deb`), `build.win`
(`FineVibe-<version>-win-x64.zip` — the template for every win target that does
not override it), and the two Windows-only overrides `build.nsis`
(`FineVibe-Setup-<version>.<build>.exe`) and `build.portable`
(`FineVibe-<version>.<build>.exe`), plus `latest.yml` for the
electron-updater/npm launcher. The `${arch}` macro is EXTENSION-aware
(`builder-util getArtifactArchName`): x64 renders `amd64` for deb/snap but
`x86_64` for AppImage/rpm — never assume one spelling for all linux targets.

**The `<build>` segment (4th version part) is the NSIS Setup and portable names
only, and it is spelled `${env.FB_BUILD}`** — `release.yml`'s `build_number`
workflow_dispatch input, falling back to `github.run_number`. It must NOT reach
`build.linux`, `build.win` or `build.mac`: `bin/finevibe.js` downloads those by
name (`:51` win zip, `:55-56` mac zip, `:63` AppImage) and
`src/main/npm-launcher.test.ts` derives the expected asset names from the very
templates, so a segment there 404s every fresh `npx finevibe` install while
every CI glob still matches. The linux template is shared by the deb and the
launcher-fetched AppImage (one string, two extensions), and mac has no
`artifactName` at all — see below, that absence is the contract. `package.json`
`version` itself stays 3-part semver (the `release.yml` version gate rejects
anything else; the deb control metadata and
`appInfo.getVersionInWeirdWindowsForm` both parse 3 parts).

Two consequences of the `${env.FB_BUILD}` spelling, both load-bearing:
- The variable MUST be present for any build that produces those two artifacts.
  An undefined env macro is a hard abort, not a dropped suffix
  (`InvalidConfigurationError` / `ERR_ELECTRON_BUILDER_ENV_NOT_DEFINED`,
  `app-builder-lib/…/out/util/macroExpander.js:41-47`), and there is no
  default-value syntax — `${env.FB_BUILD:-0}` expands literally. So every
  hand-run Windows nsis/portable build (`npm run dist`,
  `npm run dist:win:local`, the wine cross-build) has to set `FB_BUILD` (use
  `FB_BUILD=0` for a throwaway). Expansion is per-target
  (`app-builder-lib/…/out/targets/nsis/NsisTarget.js:136` — the same class serves
  the portable target, `:105`), so the linux and mac jobs never touch these two
  patterns.
- The `build-windows` Build step also passes
  `--config.buildVersion=<version>.<build>`, which is what puts the same segment
  in the PE `FileVersion`: `app-builder-lib/…/out/winPackager.js:142` sets the
  app exe's file version from `appInfo.buildVersion` (`shortVersion` is unset) and
  `app-builder-lib/…/out/targets/nsis/NsisTarget.js:388` stamps the Setup stub
  from it. `ProductVersion` stays `<version>.0` — that one is
  `getVersionInWeirdWindowsForm`, which reads `version`, not `buildVersion`.
  This is the CI stamp path: the release workflow leaves
  `win.signAndEditExecutable` on, so electron-builder's own rcedit edits the
  exe and `npm run win:stamp` never runs there (it is the local-flow bypass,
  and it takes its 4th part from `FB_BUILD` the same way).

`build.mac.minimumSystemVersion` (row 76) is electron-builder's
`LSMinimumSystemVersion`: it ships the Electron runtime's macOS floor (Electron
41 = macOS 12 Monterey; Electron 38 dropped Big Sur, 44 drops Monterey) so an
older macOS refuses to launch the app instead of dying inside dyld on missing
symbols. It is pinned in `src/main/platform.test.ts` against the declared
Electron major, so an Electron bump has to revisit it.
Versions with a `-dev` suffix normalize to dpkg
`~dev` (`0.3.9-dev` → `0.3.9~dev`) inside the deb control metadata.

Mac is the one platform with NO `artifactName` (row 72), and the missing line is
a contract rather than an oversight: the mac artifacts keep electron-builder's
default names — zips `FineVibe-<version>-mac.zip` / `FineVibe-<version>-arm64-mac.zip`
(`ArchiveTarget.build`, `app-builder-lib/…/out/targets/ArchiveTarget.js:30`,
`${productName}-${version}[-${arch}]-${os}.${ext}`; the arch part drops for the
default arch x64 through that line's ternary) and dmgs
`FineVibe-<version>.dmg` / `FineVibe-<version>-arm64.dmg`
(`DmgTarget.build`, `dmg-builder/…/out/dmg.js:25`; there the arch drops through
`expandArtifactNamePattern`'s `skipDefaultArch` instead) —
because `bin/finevibe.js getAssetName` downloads the mac zip under exactly those
two spellings.
Setting `build.mac.artifactName` replaces the pattern for BOTH mac targets, so
the zip renames and every mac `npx finevibe` install 404s on the asset — while
`release.yml`'s mac upload/verify globs (`out/*.dmg`, `out/*.zip`) still match,
so the build stays green and only the user notices. `npm-launcher.test.ts`
pins the pair (`mac.artifactName` undefined + the launcher's expected names);
the reverse troubleshooting direction — a mac install failing with
`Release v<version> not found` — is checked by comparing the assets on the
release against those two spellings before anything else. A comment cannot live
next to `build.mac` itself: electron-builder validates `build` with
`additionalProperties: false` (`app-builder-lib/scheme.json`), so any extra key
— even `"//"` — fails the build.

The cites in this section are installed-file anchors, not repo pointers: the `…`
stands for the `node_modules/` root the doc pointer checker skips by design, so
open the file under `node_modules/` to check it. All of them are read against
**electron-builder 26.8.1** (`npm ls electron-builder`) — a bump invalidates the
line numbers, re-derive them.

`build.mac.forceCodeSigning: true` keeps a mac build honest: app-builder-lib's
`fallBackToAdhoc` (`MacPackager.sign`,
`app-builder-lib/…/out/macPackager.js:215`, consumed at `:249-252`) otherwise
signs arm64 builds with a fresh ad-hoc identity whenever the real identity is
missing, so each release
carries a different signer and macOS treats the update as a different app.
With the flag the same build fails loudly instead
(`reportError` → throw,
`app-builder-lib/…/out/codeSign/macCodeSign.js:75-76`). Because app-builder-lib
rejects `identity: null` combined with the flag (`MacPackager.sign`'s
`qualifier === null` guard,
`app-builder-lib/…/out/macPackager.js:217-218`), the
`artifacts_only` gate leg of `release.yml` overrides both
(`-c.mac.identity=null -c.mac.notarize=false -c.mac.forceCodeSigning=false`);
release runs keep the flag and the loud failure.

## Build output directories

`dist/` holds compiled app code only (tsc/esbuild: `dist/main`,
`dist/preload`, `dist/renderer`). Every electron-builder artifact —
Setup.exe, zips, portable exe, `win-unpacked/`, `latest.yml`, blockmaps,
debs, AppImages, dmgs — lands in `out/`, set by
`build.directories.output`. `npm run build:renderer` starts by deleting
`dist/renderer` (`scripts/build-renderer.mjs:37`, `676a5070`), so a rebuild can
never leave an orphan chunk from an earlier bundle behind in the tree that gets
packed. The split means wiping builder artifacts never
destroys the compiled tree (and vice versa); CI upload globs and local
verification commands read `out/*`. `npm run pack` / `npm run dist` /
`npm run dist:win:local` all write there; the local Windows flow also
deletes `out/win-unpacked` automatically after the nsis+zip legs.

## Local pipeline

`dist/` is the `npm run build` output (tsc main + preload, esbuild renderer,
`scripts/copy-assets.js`) and is what `electron .` consumes — `npm start` /
`npm run dev` build first, then launch it. `out/` is the electron-builder
artifact tree (see [Build output
directories](#build-output-directories)). `npm run dist:win:local` produces
the standalone `out/FineVibe-Setup-<version>.<build>.exe` installer
(`FB_BUILD` must be set — see [Artifact matrix](#artifact-matrix); `FB_BUILD=0`
is the local convention) as one gated
chain: dir build → `win:verify:native` → `win:stamp` → `win:verify` →
nsis+zip repack from `out/win-unpacked` → `win:verify:setup`, so a native-ABI,
stamp or identity failure aborts before anything ships. `npm run clean` removes `dist/` and `out/`; an
unbuilt tree then fails fast — the `prestart`/`predev` gate
(`scripts/require-built.js`) lists the missing artifacts before Electron
starts, and the boot guard in `src/main/main.ts`
(`rendererIsBuilt`) shows a "FineVibe is not built" dialog naming the
missing renderer entry, instead of exiting silently and letting a stock
Electron welcome window appear.

## Disk hygiene

- `npm run clean` — removes `dist/`, `out/`, `coverage/`, and any
  `*.tsbuildinfo` in the repo root.
- `npm run clean:caches` (`scripts/clean-caches.js`) — prunes the
  electron / electron-builder download caches
  (`%LOCALAPPDATA%\electron\Cache`,
  `%LOCALAPPDATA%\electron-builder\Cache`, `~/.cache/electron*`,
  `~/Library/Caches/electron*`) and FineVibe temp-scratch entries in
  `%TEMP%` older than 24h. Prints freed MB per target; `--dry-run` shows
  what would be freed without deleting. The download caches regrow on the
  next build — CI caches them with `actions/cache` keyed on the lockfile,
  so CI builds after a prune only pay one re-download.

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
- apt `Depends` on the standard Electron runtime set (libgtk-3-0, libnss3, …)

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

### AppImage launch posture: always extract-and-run (Ubuntu 24.04)

A bare AppImage mounts itself through FUSE: its runtime `dlopen`s
`libfuse.so.2` at startup. Ubuntu 24.04 no longer ships `libfuse2`, so
launching the downloaded AppImage there dies before any window appears with
`dlopen libfuse.so.2: No such file or directory`. `/dev/fuse` is NOT a usable
probe for that capability: fuse3 creates the node on 24.04, so the probe
reports "mountable" on exactly the systems where the mount then fails — a
dead mount and no window. The npm launcher therefore ALWAYS takes the
self-extraction path: the spawn carries `APPIMAGE_EXTRACT_AND_RUN=1` (the
runtime extracts to a temp dir on every start — works everywhere, costs a
temp copy per launch), and writes the same `env APPIMAGE_EXTRACT_AND_RUN=1 …`
prefix into the installed `.desktop` `Exec` so desktop launches take the same
path. The FUSE mount path is opt-in only: `FINEVIBE_APPIMAGE_MOUNT=1` on a
host that also has `/dev/fuse` (the probe survives purely as that opt-in's
precondition). Only the Exec
*program* is replaced there: the embedded entry's arguments carry over, which
is how `--no-sandbox` (electron-builder ships `Exec=AppRun --no-sandbox %U`,
the bundled `chrome-sandbox` being 0755 non-setuid) survives the rewrite —
dropping it aborts the launch on distros that restrict unprivileged user
namespaces. `--appimage-extract-and-run` is the one argument dropped, because
the `env` prefix is the same instruction. The `.deb` is a plain installed tree
and is unaffected.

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
