# Packaging and releases

> **Read this when** changing `package.json` build config, artifact names/templates, release workflows, icons,
> updater behavior, Linux/Windows packaging, or anything that affects what ships and how users install it.
>
> **Key facts**
> - `package.json` `version` is `<major>.<minor>.<build>` ([scheme](release.md#version-scheme)), always three parts;
> the 4th segment `${env.FB_BUILD}` is a file marker, not the version's `build`, and belongs ONLY to the
> NSIS/portable `artifactName` templates — adding it to linux/win/mac templates makes every `npx finevibe`
> install 404 while CI stays green (`bin/finevibe.js`, `src/main/npm-launcher.test.ts`).
> - `build.mac` must have NO `artifactName` key: the npm launcher downloads electron-builder's default mac zip
> names, and a comment key is also fatal (electron-builder rejects extra keys); `npm-launcher.test.ts` pins
> this.
> - `build.mac.minimumSystemVersion` ships Electron's macOS floor and is pinned in `src/main/platform.test.ts`
> — an Electron major bump must revisit it.
> - Icons are generated: edit `scripts/icon-art.mjs`, run `node scripts/generate-icon.mjs && npm run icons`,
> and commit the regenerated master plus `build/` assets; `src/renderer/provider-icons.test.ts` fails on any
> missing/duplicate/malformed provider mark.
> - Distributions land in `dist/` (compiled code only) and electron-builder artifacts in `out/`
> (`build.directories.output`); never point CI globs or verification at the wrong tree.
> - deb must be built on Linux (node-pty compiles from source for the target ABI); a cross-built deb packs
> host `.node` binaries that crash on Ubuntu. Native modules auto-unpack from asar.
> - Auto-update is fail-closed: deb (`build.deb.publish: null`) and portable `.exe` are excluded;
> `initAutoUpdater` (`src/main/auto-updater.ts`) disables itself on a foreign baked feed, and the npm launcher
> requires `FINEVIBE_RELEASE_REPO`.
> - Linux posture: the AppImage uses the static runtime (no libfuse2) and our own start script,
> `scripts/linux/AppRun`, which adds `--no-sandbox` only where user namespaces are restricted; the npm
> launcher runs it with `APPIMAGE_EXTRACT_AND_RUN=1`. Never add an Ozone/Wayland hint — the app is intentionally on XWayland until a
> tested migration.

**Sections**
- [Icons](#icons)
- [Artifact matrix](#artifact-matrix)
- [Build output directories](#build-output-directories)
- [Local pipeline](#local-pipeline)
- [Disk hygiene](#disk-hygiene)

How FineVibe ships. Build configuration lives in `package.json` under `build`
(`electron-builder`); release automation lives in
[`.github/workflows/release.yml`](../.github/workflows/release.yml).

## Icons

The icon master is `assets/icon-source.png` (1024×1024, tracked), rendered by
`scripts/generate-icon.mjs` (pure Node, SDF; deterministic — reruns are
byte-identical). `npm run icons` (`scripts/build-icons.mjs`, via `png2icons`)
derives the packaged assets. Every packaging entrypoint runs it before
`electron-builder` — `pack`/`dist` locally, all three release jobs,
`package-ubuntu.yml`, and `checks.yml` (CI) — so packages are built from the master:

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

- **Renderer favicon** — `scripts/copy-assets.js:34` copies
  `build/icon.png` into the renderer dist; `src/renderer/index.html:27`
  links it as `rel="icon"`.
- **Windows app exe stamp** — `scripts/edit-win-exe.mjs` writes
  `build/icon.ico` + version resources into
  `out/win-unpacked/FineVibe.exe` via the `rcedit` npm package (see
  [Icon-stamped Windows builds without Developer Mode](packaging-platforms.md#icon-stamped-windows-builds-without-developer-mode)).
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
  (`.github/workflows/release.yml:619`): it renders the built exe's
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
pi-bolt). `scripts/copy-assets.js:37-40` copies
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
| `build` | macos-15 | `dmg`, `zip` (signed + notarized) | arm64 + x64 |
| `build-linux` | ubuntu-24.04 (pinned) | `AppImage`, `deb` | x64 |
| `build-windows` | windows-2022 | NSIS Setup `.exe`, portable `.exe`, `zip` | x64 |

Artifact names come from the `build.*.artifactName` templates: `build.linux`
(`FineVibe-<version>-linux-amd64.deb`), `build.win`
(`FineVibe-<version>-win-x64.zip` — the template for every win target that does
not override it), and the two Windows-only overrides `build.nsis`
(`FineVibe-Setup-<version>.<marker>.exe`) and `build.portable`
(`FineVibe-<version>.<marker>.exe`), plus `latest.yml` for the
electron-updater/npm launcher. The `${arch}` macro is EXTENSION-aware
(`builder-util getArtifactArchName`): x64 renders `amd64` for deb/snap but
`x86_64` for AppImage/rpm — never assume one spelling for all linux targets.

**The `<marker>` segment (a 4th number, not the version's `build`) is the NSIS Setup and portable names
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
  `--config.buildVersion=<version>.<marker>`, which is what puts the same segment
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

## License files

`LICENSE` and `THIRD-PARTY-NOTICES.md` ship in every package: next to `app.asar` through `build.extraResources`,
and in the npm tarball through `files`. The second file carries the MIT notice of Vibeyard, the project FineVibe
began from; that license asks for its notice in every copy, so neither entry may be dropped
(`src/main/npm-launcher.test.ts` pins both).

## Build output directories

`dist/` holds compiled app code only (tsc/esbuild: `dist/main`,
`dist/preload`, `dist/renderer`). Every electron-builder artifact —
Setup.exe, zips, portable exe, `win-unpacked/`, `latest.yml`, blockmaps,
debs, AppImages, dmgs — lands in `out/`, set by
`build.directories.output`. `npm run build:renderer` starts by deleting
`dist/renderer` (`scripts/build-renderer.mjs:38`, `676a5070`), so a rebuild can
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
the standalone `out/FineVibe-Setup-<version>.<marker>.exe` installer
(`FB_BUILD` must be set — see [Artifact matrix](#artifact-matrix); `FB_BUILD=0`
is the local convention) as one gated
chain: `test:gates` (docs, typecheck, suite + coverage floor) → dir build → `win:verify:native` → `win:stamp` → `win:verify` →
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

Update policy, the .deb, per-platform launch posture and Windows/deb verification live in [packaging-platforms.md](packaging-platforms.md).