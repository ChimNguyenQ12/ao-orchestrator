# Skills

Ready-made instructions (Agent Skills format: a folder with a `SKILL.md`, sometimes with scripts and references) that agents follow when you mention them as `@skill-id` in a goal or follow-up. Browse them on the **Skills** page of the web UI.

- `core/` — skills written for this project (tracked in git).
- Every other folder is a collection imported from a public GitHub repository listed in `sources.json`. They are **not committed**: `npm start` downloads them once in the background, and `npm run skills:update [source-id …]` refreshes them.
- Only redistributable skills are imported: the skill's own LICENSE, else its `license:` field, else the repository's license must be permissive (MIT, Apache-2.0, BSD, ISC, CC0, CC-BY). Each collection gets a `SOURCE.md` (repository, commit, license per skill); skipped ones are listed in `SKIPPED.md`.
- To add a source, add `{ "id": "...", "repo": "https://github.com/...", "include": [...] }` to `sources.json` and run `npm run skills:update <id>`. Leave out `include` to import all of a repository's skills.
- Your own skills: `~/.agent-orchestrator/skills/<name>/SKILL.md` (shown as collection "mine"; they take precedence over bundled ones with the same name).
