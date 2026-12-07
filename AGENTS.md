# slopdaw

slopdaw is an open-source digital audio workstation (DAW), licensed under [LICENSE](LICENSE). All code, docs and config here are written by AI agents. The maintainer sets direction, reviews and makes the decisions.

You have no memory of earlier sessions and neither will the next agent. Everything that matters must end up in the repository: code, this file, a unit's `AGENTS.md`, or a decision record. Nothing important may live only in a chat.

## Status

Nothing is built yet and the tech stack is not chosen.

The first piece of work is choosing it: research the options (platform, audio engine language, UI technology, audio I/O, plugin formats), present the tradeoffs with sources, and let the maintainer decide. Do not pick a stack, add a toolchain or scaffold code before that decision is made. The change that introduces the stack also:

- records the decision in `docs/decisions/` (see Decisions),
- replaces this Status section and fills in Stack, Layout and Commands below,
- adds `scripts/check.sh`, the one command that verifies the whole repo,
- adds CI that runs `scripts/check.sh` on every push to `main`,
- adds a Claude Code `Stop` hook in `.claude/settings.json` that runs `scripts/check.sh` when the working tree has changes and exits 2 on failure, so the agent keeps working until it passes.

## Stack

Not chosen.

## Layout

Not set. It is defined together with the stack.

Each unit of code (an app or a library) gets its own `AGENTS.md`: purpose in 1-2 sentences, entry points, commands, interfaces other units depend on, constraints and pitfalls. Keep it under 100 lines and only write what reading the code would not tell you. Next to it goes a `CLAUDE.md` containing only `@AGENTS.md`, so Claude Code loads it when it touches the unit. Antigravity does not load nested `AGENTS.md` files on its own, so read a unit's `AGENTS.md` before changing that unit. Create it together with the unit and keep it true in the same commit as any change that affects it.

## Commands

None yet. Once `scripts/check.sh` exists, run it after every change. Work is not done until it passes.

## How to work

- Make it work first, in small steps. No speculative abstractions, options or layers for needs nobody has stated.
- Do not invent product requirements. When a product or architecture question has no recorded answer, ask the maintainer and give the options with their tradeoffs.
- Verify before you call something done: run the checks, and for anything a user hears or sees, run the app. If you could not verify something, say so plainly.
- Tests exist to catch breakage a user would notice and regressions in performance (CPU, memory, latency, size). Do not write tests that restate the implementation or exist only for coverage.
- Every dependency's license must be compatible with [LICENSE](LICENSE). If unsure, ask before adding it. Pin exact versions and prefer few, well-maintained dependencies.
- Code, comments, docs and commit messages are in English.

## Decisions

Record every decision that is not obvious from the code (stack, architecture, file formats, real-time constraints, a rejected approach) in `docs/decisions/NNNN-short-title.md`, numbered from `0001`. Each record has the date, context, the decision, alternatives considered and consequences. Create the folder with the first record.

Read the records for an area before working in it. Do not reverse a decision without asking the maintainer; if it changes, write a new record that supersedes the old one. This file holds the current rules; the reasons live in the records.

## Git

- Commit and push directly to `main`. Outside contributors open pull requests from forks.
- Conventional Commits: `feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `build`, `ci`, `chore`, with a scope when it helps, e.g. `feat(engine): add a sine oscillator`. Imperative, lowercase, no trailing period.
- Every commit covers exactly one thing, so a reviewer can read it without switching context. Split work along its natural parts, and keep each commit passing `scripts/check.sh`.
- Never force push or rewrite pushed history. Never commit secrets or `.env` files.
- After pushing, check CI. A red `main` is fixed before anything else.

## Agent setup

This file is the single source of truth for every coding agent. Claude Code reads it through `CLAUDE.md`, which contains only `@AGENTS.md`. Antigravity and other tools that support `AGENTS.md` read it directly. Put rules here, never in `CLAUDE.md`, and do not add a `GEMINI.md`. Keep this file under 200 lines; move unit-specific detail into the unit's `AGENTS.md`.

- Claude Code: shared config in `.claude/settings.json` (permissions now, hooks once there is something to run). Personal overrides go in `.claude/settings.local.json` and `CLAUDE.local.md`, both gitignored.
- Antigravity: reads `AGENTS.md` and the `.agents/` folder. It documents no committed permissions file; permissions are set per user in the app.
- Skills (none yet): add one only for a repeated multi-step workflow. Use the Agent Skills format, `SKILL.md` with `name` and `description` frontmatter. Put it in `.agents/skills/<name>/`, which Antigravity reads, and link it for Claude Code with a per-skill symlink `.claude/skills/<name> -> ../../.agents/skills/<name>` (Claude Code documents per-skill symlinks, not a symlinked `.claude/skills` folder). Confirm in a new session that both tools list it.
- Anything that must happen every time belongs in a hook or in `scripts/check.sh`, not in prose here.
- Changes under `.claude/` or `.agents/` load only in a new session.
