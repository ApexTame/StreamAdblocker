---
name: commit
description: Draft Stream Adblocker commit messages that explain the change and its benefit. Document bug reproduction and the fix, and create commits when requested.
---

# Commit

Base the message on the final diff and the evidence from the task. Create a Git commit only when the user asks for one.

Follow the user's requested wording, format, and level of detail. Use the guidance below for choices the user leaves open.

## Subject

Use `<type>(<scope>): <change>` or `<type>: <change>`. Choose the type that describes the main purpose (`feat`, `fix`, `ref`, `docs`, `chore`, `perf`, `style`, `test`, `build`, or `ci`). When a change targets a specific streaming platform, use the platform name as the scope (`Twitch`, `Kick`, `Peacock`, `YouTube` — e.g. `fix(Twitch): ...`, `feat(Kick): ...`, `fix(Peacock): ...`, `feat(YouTube): ...`) instead of generic subsystem scopes like `playback`, `gql`, or `hls`. For shared or non-platform changes, use a short area scope (`popup`, `badge`, `overlay`, `background`, `build`, `release`, `docs`) or omit the scope when cross-cutting. Keep the subject brief and name the outcome.

## Body

Give substantive changes a body that a maintainer can understand without the task conversation. Open with the change or the problem in a plain sentence. Use short paragraphs and add bullets or numbered steps when useful. Keep the rationale in the prose and omit canned labels such as `Why:`. A subject alone is enough for trivial edits.

- Describe the prior behavior, limitation, or requirement and who or what it affected.
- Explain the implementation decisions that produce the new behavior. Name the relevant module, setting, or lifecycle boundary when it helps a reader locate or understand the change. Group related changes and explain consequential trade-offs.
- Connect each important change to a concrete benefit. For a feature, describe what users can now do. For a refactor, explain the duplication, ownership problem, or failure path removed. For performance work, explain the mechanism and use comparable before-and-after measurements when available.

Include verification details in the commit message only when requested. Keep any requested changelog entry user-facing and concise.

### Bug fixes

- **Reproduction** — Give the shortest repeatable sequence on the affected version. Include the browser, surface, settings, data, and timing when they matter. State what happened, what should have happened, and whether it was intermittent if known. Label reported symptoms, inferred triggers, and controlled reproductions accurately. If the bug could not be reproduced, say so and identify the evidence used to diagnose it.
- **Root cause and fix** — Trace the trigger to the code or state that caused the symptom. Explain what the patch changes and why it prevents the failure. Describe edge cases or fallbacks that shaped the fix. Mark an inferred cause as such.

For a bug fix, this detail can carry the motivation, implementation, and benefit. Repeat a point only if the second mention adds evidence or context.

### Example with a mid-roll quality regression

```text
fix(Twitch): Upgrade temporary 480p ad fallbacks back to HD

Observed on live Twitch channels during multi-ad breaks and verified with a
controlled playlist fixture.

1. Watch a 1080p stream when an ad break starts while authenticated HD
   backups are dirty.
2. Recovery falls back to picture-by-picture (480p).
3. Wait for HD backups to turn clean. The stream stays stuck at 480p until
   the page is refreshed instead of returning to HD.

Once activeBackup was set to a 480p variant, recovery reused it on every poll
and anonymous HD requests still sent Client-Session-Id. Separate HD candidates
from low-resolution fallbacks, strip Client-Session-Id on anonymous tokens,
and periodically probe fresh HD backups while on a low-res bridge so playback
upgrades to HD automatically without refreshing.
```

## Workflow

1. Confirm the checkout with `git rev-parse --show-toplevel` and inspect `git status --short`, the unstaged diff, and the staged diff. Identify the requested change and preserve unrelated edits and staged work. If there is no Git worktree, explain the blocker for a commit. Initialize a repository only when requested.
2. For a message-only request, draft from the relevant diff and known behavior. Return the message without staging or committing. Use a structured response only when requested.
3. For an authorized commit, run the applicable checks in the root `AGENTS.md`, fix failures caused by the requested change, and report unrelated failures.
4. Stage only the intended files or hunks. Keep credentials, test profiles, and unrelated changes out of the commit. If the existing index prevents a scoped commit while preserving someone else's staging, resolve the scope with the user before proceeding.
5. Run `git diff --cached --check` and review the staged summary and patch. Write the message from that final diff and the known behavior.
6. Create the commit with `git commit --file <path>` using a temporary message file outside the worktree. Preserve real newlines and literal text, then remove the temporary file. Amend, push, or open a PR only when authorized.
7. Check the resulting commit and working tree status. Report the commit hash, subject, relevant validation, and any outstanding changes that affect the handoff.
