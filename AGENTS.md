# Repository agent instructions

These instructions apply throughout this repository. Maintain shared rules here
so Codex, Cursor, and other agents that support `AGENTS.md` use the same source.
`CLAUDE.md` imports this file for Claude Code compatibility. Cursor's Bugbot
review instructions remain in `.cursor/BUGBOT.md`.

## Required debugging skills

For bug fixes, failing tests, stalls, hangs, or unexpected behavior, read and
follow both shared skills before investigating or changing code:

- [Debugging techniques](.agents/skills/debugging/SKILL.md)
- [Debugging delegation](.agents/skills/debugging-delegation/SKILL.md)

The delegation skill permits a direct fix when tracing yields a confident
diagnosis; otherwise delegate as it describes. Use the equivalent delegation
tools supported by your agent. If delegation is unavailable, follow the same
structured diagnosis directly and state that limitation. Provide both skills
to debugging sub-agents; do not assume they inherit the parent's instructions.

These skills are required for debugging even if your agent does not automatically
discover `.agents/skills/`. Read the linked files directly in that case.

## Required modularization skill

For initial architecture and API design, modularization, or refactoring ownership
and module boundaries, read and follow
[Architecture, Modularization, and API Design](.agents/skills/modularization/SKILL.md).
Read it directly if your agent does not discover repository skills. It guides
the requested work; it does not authorize unrelated architectural changes.

---

# Read Project Overview First

At the start of each conversation, read `OVERVIEW.md` in full before diving
into the task. It provides the conceptual foundation and links to detailed
docs. Read the linked docs as they become relevant to the task at hand.

The puzzles are written in Rue. Its docs, at
<https://github.com/xch-dev/rue-docs>, cover the language, its type system, and
its CLI. The Rue project is
configured by `Rue.toml`, and its sources are in `puzzles/`: the unroll puzzle,
the referee and the layouts it shares with validators
(`puzzles/referee/types.rue`), the games under `puzzles/games/<key>/`, and test
programs under `puzzles/test/`. Before writing or reviewing a game's handlers
or factory, read `puzzles/games/types.rue`, which has the shared factory,
handler, and validator types, and
[`puzzles/games/handler_api.md`](puzzles/games/handler_api.md), which describes
their calling conventions. Use those types rather than local copies. `build.rs`
compiles the programs to `clsp/` and `games/<key>/clsp/`; format with
`rue fmt`.

**Build/test commands:** Use `./cb.sh` for builds, `./ct.sh` for targeted or
interactive test runs, and `./ct-automation.sh` for automated/LLM full-suite
runs. Never use `cargo test` directly.

---

# Use git for file operations

When adding, removing, or moving files in this repo, always use git commands:

- **Remove files:** `git rm <path>` (not `rm` or the Delete tool)
- **Move/rename files:** `git mv <old> <new>` (not `mv`)
- **Add new files:** create the file, then `git add <path>`

This keeps the index in sync and avoids forgetting to stage changes.

---

# shadcn components come from the CLI

Never hand-write shadcn/ui components. They live in the shared workspace
package `shared/ui` (`chia-gaming-ui`), used by the player app and game
packages. Add or update them with the CLI from `shared/ui/`:
`pnpm dlx shadcn@latest add <component>` (`--overwrite` to update), and import
them as `chia-gaming-ui/components/<name>`. Keep the generated code as-is apart
from Prettier formatting. Project composites built from them go in
`shared/ui/src/blocks/`. Theme them by mapping shadcn tokens (`input`, `ring`,
`primary`, ...) to the app palette in the `@theme` block of
`front-end/src/index.css`, and adjust usage through `className` or `data-slot`
selectors at the call site.

Verify every icon, logo, and colored UI element against both light and dark
themes before handing it off. Brand marks with light colors (like the lime Chia
leaf) need a backing tile or a theme-specific variant to keep contrast.

When a field takes free-form input but should also offer presets (hub URLs,
amounts), use one editable field with suggestions (Base UI `Autocomplete`), not
a select with a "Custom…" option that reveals a second input.

Games share UI only through `chia-gaming-ui` (`shared/ui`), never through
`games/host`, props-injected components, or front-end imports. Games still own
their amount formatting, validation copy, and settlement text. `chia-gaming-ui`
must not import the player app or games.

---

# Early-release compatibility and versioning

During early deployment, releases may break compatibility with earlier peer
protocol and app-owned persistence formats. Revisit this policy when the project
moves to stable releases. Keep explicit browser envelope versions, WASM cradle
schemas, IndexedDB upgrade boundaries, and peer capability hooks for migration
and negotiation.

- Leave the peer protocol version unchanged throughout development. If the
  release breaks peer compatibility, bump the protocol version as one of the
  final changes immediately before publishing the release.
- Advance app-owned format versions during release preparation when the release
  changes those formats. Decode only the current format unless the release
  explicitly requires migration from a supported predecessor.
- Keep encoders and decoders symmetric so data written by a build round-trips
  and restores in that build.

Preserve deployed external contracts, including wallet RPC and simulator JSON
behavior, Chia offer compression dictionaries and bech32 handling, on-chain
protocol behavior, and historical signed-unroll recognition.
