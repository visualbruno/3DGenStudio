# genstudio CLI (prototype)

Drive a running 3D Gen Studio from a shell, a script or CI.

The CLI is a client of the app's MCP server (`POST /mcp`). Every MCP tool is a
command. Commands, flags, types and help text are read from the server at
runtime, so the CLI always matches the app it talks to. Adding a tool to
`mcp/tools/` adds a command with no change here.

## Install

The app must be running (the desktop app, or `npm run dev` in a checkout).

From a checkout:

```sh
npm run genstudio -- status          # no install
npm link                             # or put `genstudio` on PATH
genstudio status
```

The desktop app ships it too, running on the app's own Electron runtime
(`ELECTRON_RUN_AS_NODE`), so no Node install is needed:

| Build | How `genstudio` is reached |
|---|---|
| Windows installer | `resources\bin\genstudio.cmd`; the installer adds `resources\bin` to PATH (user or machine, by install mode) through `resources\cli-path.ps1`, and a real uninstall removes it (an update leaves it) — `build/installer.nsh` |
| Linux .deb | `/usr/bin/genstudio` → `/opt/3D Gen Studio/resources/bin/genstudio` — `build/linux/after-install.tpl` |
| macOS | `Contents/Resources/bin/genstudio`; the user symlinks it into `/usr/local/bin` (no install step to hook) |
| Linux AppImage | `<AppImage> --cli <args>` — `electron/main.cjs` |
| Windows Portable | not supported (unpacks to a new temp folder every run) |

The launchers live in `build/bin/`. `npm run check:packaging` fails when the
CLI or one of its imports is missing from `files:`, when a launcher names the
wrong executable, when `build/linux/*.tpl` drift from electron-builder's stock
scripts, or when `build/bin/genstudio` is not committed as 100755.

## Use

```sh
genstudio tools                      # every command, by group
genstudio tools --group mesh --json
genstudio describe optimize_mesh     # parameters, types, ranges, defaults
genstudio optimize-mesh --help       # same thing; dashes or underscores

genstudio list_projects
genstudio create_project --name "Robot Concept" --preset graph
genstudio upload_asset --project-id 3 --file-path ./robot.png
genstudio optimize_mesh --project-id 3 --asset-id 41 --options.target-faces 20000
genstudio view_asset --project-id 3 --asset-id 41 --out-dir previews
```

| Parameter form | Example |
|---|---|
| Name in kebab, camel or snake case | `--project-id 3`, `--projectId=3` |
| Boolean | `--confirm`, `--no-confirm`, `--confirm false` |
| Number list | `--asset-ids 4,5,6` |
| String list (repeat the flag) | `--tags hero --tags "red, shiny"` |
| Object as JSON | `--metadata '{"source": "cli"}'` |
| Nested field (dotted) | `--options.simplify-ratio 0.3` |
| Every parameter at once | `--args '{...}'`, `--args @params.json`, `--args -` (stdin) |

Flags override values given with `--args`.

## Output

- **stdout** carries only the JSON result, so it pipes into `jq` or a script.
- **stderr** carries progress, notes that come with a result, the paths of
  saved images, and errors.
- **Images** a tool returns (`view_asset`, previews) are written to
  `--out-dir`, or the current directory if it isn't set.

| Exit code | Meaning |
|---|---|
| 0 | OK |
| 1 | The tool reported an error, or timed out |
| 2 | Usage error: unknown command or parameter, bad value, missing required parameter |
| 3 | The app could not be reached |
| 130 | Interrupted with Ctrl+C |

## Options

| Option | |
|---|---|
| `--url <url>` | App URL. The default is discovered the same way as `mcp/stdio.js` (`mcp/discover.js`); env `GENSTUDIO_URL` |
| `--token <token>` | Bearer token for an app with an MCP token set; env `GENSTUDIO_TOKEN` |
| `--timeout <sec>` | Give up after this long *without progress* (default 3600; `0` = never) |
| `--out-dir <dir>` | Where returned images are saved |
| `--compact` | One-line JSON |
| `-q`, `--quiet` | No progress on stderr |

## Remote apps

Against a local app, relative paths in parameters named `*Path`, `*Paths`,
`*Folder` or `*Dir` are resolved against your current directory. A remote app
(Docker server mode, another PC) reads those paths on **its own** disk, so
`upload_asset` and the export tools need paths on the server there.

## Tests

```sh
npm run test:cli    # argument parsing; no app needed
```
