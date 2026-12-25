<p align="center">
  <img src="build/icon.png" alt="FineVibe" width="128" />
</p>

<h1 align="center">FineVibe</h1>

<p align="center">
  <strong>A desktop IDE for AI coding agents.</strong><br/>
  Run Claude Code, Codex, GitHub Copilot, Gemini CLI, Pi, Pi-Bolt and Oh my Pi side by side in one window,<br/>
  and see at a glance which one is working, which is done and which is waiting for you.
</p>

<p align="center">
  <a href="https://github.com/leo-3889/finevibe/releases/latest">Download</a> ·
  <a href="docs/FEATURES.md">Features</a> ·
  <a href="https://github.com/leo-3889/finevibe/discussions">Discussions</a> ·
  <a href="https://github.com/leo-3889/finevibe/issues/new/choose">Report a problem</a>
</p>

---

FineVibe runs the real command-line tools you already have installed, with your own logins, each in its own
terminal. Around them it adds what a plain terminal lacks: live status, a task board, a built-in browser, Git,
history and separate profiles. It has no telemetry or analytics.

## Highlights

### Sessions

- **Many agents at once** — tabs, named tab groups, split view, or a swarm grid that shows every session together.
- **Live status** — each session shows whether it is working (`…`), waiting for you (`?`), done (`✓`) or idle
  (`·`), with optional desktop notifications and a sound when one needs you. This also works for tools that have no hook system.
- **Resume and history** — sessions are recorded from the start. Search them, pick one up again after a restart,
  or export it as a zip or a single transcript.
- **Cost and context tracking** — spend, tokens and context window per session (Claude Code only).
- **A terminal that behaves** — select text by dragging even in full-screen apps, paste images and files
  straight into any agent, and keep a plain project shell one shortcut away.

### Projects

- **Kanban board** — write a task and run it: an agent starts on it, and the card moves to Done when the session
  completes.
- **Files and Git** — file tree, diffs, staging and worktrees next to your sessions.
- **An organized sidebar** — folders, search, and stars for the projects you use most.
- **Start from a URL** — paste a GitHub or Codeberg address to clone the repository and create the project.

### Working with agents

- **Built-in browser** — click an element, draw on the page or record a flow, then send it to an agent as a
  prompt.
- **Team** — reusable personas with their own role and system prompt, each of which can be pinned to one tool.
- **Profiles** — separate logins and settings per tool (Claude Code, Pi, Oh my Pi), chosen per session, per
  project or as a default.
- **Live sharing** — share a terminal with someone over an encrypted peer-to-peer connection, read-only or
  read-write.
- **MCP inspector and session inspector** — look at what your MCP servers offer and what a session is doing.

Light and dark themes, English and Chinese. [`docs/FEATURES.md`](docs/FEATURES.md) describes every feature in
detail.

## Install

You need at least one supported tool, installed and signed in. FineVibe looks for it on your `PATH`.

Get the latest build from [Releases](https://github.com/leo-3889/finevibe/releases/latest). All builds are x64.

| System | File |
|---|---|
| Windows, installer | `FineVibe-Setup-<version>.<build>.exe` |
| Windows, portable | `FineVibe-<version>.<build>.exe` |
| Windows, zip | `FineVibe-<version>-win-x64.zip` |
| Debian / Ubuntu | `FineVibe-<version>-linux-amd64.deb` |
| Other Linux | `FineVibe-<version>-linux-x86_64.AppImage` |

**Windows** builds are not signed yet, so SmartScreen asks before the first run.

**Debian / Ubuntu:**

```bash
sudo apt install ./FineVibe-<version>-linux-amd64.deb
```

**AppImage**, no installation needed:

```bash
chmod +x FineVibe-<version>-linux-x86_64.AppImage
./FineVibe-<version>-linux-x86_64.AppImage
```

The Linux packages are checked on Ubuntu 22.04, 24.04 and 26.04, Debian 12 and 13, Fedora 43 and Arch Linux.

**macOS** has no download yet; you can [build it from source](#build-from-source).

### Updates

The Windows installer version and the AppImage check this repository's releases shortly after start and every 4
hours, then update themselves. The `.deb` and the portable `.exe` are updated by downloading the new version.
Preferences → About → **Check for Updates** tells you which case applies to you.

### Launcher

The npm package is not published yet. From a clone, the launcher downloads the matching release, verifies its
checksum and starts it (Node 18 or newer):

```bash
FINEVIBE_RELEASE_REPO=leo-3889/finevibe node bin/finevibe.js
```

## Good to know

- FineVibe is used day to day on Windows. Linux and macOS run the automated tests but get less hands-on use.
- Plan mode is offered only for tools that support it at startup: Claude Code, Copilot, Gemini and Oh my Pi.
- Pi-Bolt shares `~/.pi/agent` with Pi. Sessions you start with `pi-bolt` in a terminal outside FineVibe are
  listed under Pi.
- Coming from Vibeyard? Your projects and settings are copied over on first launch, and `~/.vibeyard` is left in
  place.

## Build from source

Requires Node 24 (`.nvmrc`).

```bash
git clone https://github.com/leo-3889/finevibe.git
cd finevibe
npm install
npm start     # builds, then launches (no hot reload)
npm test
```

## Documentation

[`docs/README.md`](docs/README.md) is the index: architecture, providers, session lifecycle, security, performance,
packaging and testing.

## Contributing

Bug reports, ideas and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems
privately, as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). FineVibe began as a fork of Vibeyard; its notice is in
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

FineVibe is an independent project, not affiliated with the makers of the tools it runs.
