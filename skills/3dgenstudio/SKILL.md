---
name: 3dgenstudio
description: Use the 3D Gen Studio CLI to discover a running instance, select a project by ID, and inventory its images, meshes, edits and versions.
---

# Studio project inventories

1. Locate the user's selected 3DGenStudio checkout and run Node.js 20 or later from its repository root. If the checkout is ambiguous, ask which one to use. See the [CLI reference](../../docs/cli.md) for syntax, connection options and errors.
2. Run `node cli/index.js status` to discover Studio. Use `--base-url <origin>` if the user specifies a target. Pin subsequent Studio operations to the resolved origin with `--base-url`.
3. Inspect the relevant command with `node cli/index.js schema <dotted-command-name>`. Use its input schema and supported output formats. Help and schema work offline.
4. Run `node cli/index.js --base-url <origin> projects list`. If the list is empty, report that and stop. Select the matching numeric project ID. When multiple projects match, present their names and IDs and wait for the user's selection before any project-specific reads.
5. Use `projects summary` with `--json` and an object containing the selected `id`, or pipe the object to `--json -`. The summary includes the project identity and unique asset ID/type pairs for linked edits and versions. Preserve linked children with parents outside the project. Query `assets library` separately when requested.
6. Use `--fields` to limit output to needed fields, retaining project identity and asset IDs for verification. Use NDJSON for supported large flat lists. Verify the selected ID and count distinct asset IDs by type. Check that the sum equals the number of unique IDs. Report the project name, ID, compact counts and requested asset IDs.

## If a connection or read fails

Check exit status and parse stdout only for successful operations. On failure, report the structured error code and operation from stderr and the attempted target when known. For `UNREACHABLE` or `TIMEOUT`, ask the user to start or check Studio and verify the specified target before retrying. For access denial or cancellation, stop. Consult the CLI reference for other errors. Report failed or incomplete inventory as such.
