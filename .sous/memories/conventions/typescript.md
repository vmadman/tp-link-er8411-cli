## Language: TypeScript

The CLI is written in TypeScript. Rulings by the user in an agent session (2026-11-27): "If
possible, I want our CLI tool to be written in TypeScript.", and, after weighing Python (which the
CLI-Anything plugin assumes) against it: "TypeScript".

- Follow CLI-Anything's method (`cli-anything-plugin/HARNESS.md`): its phases, layout, `--json` on
  every command, REPL as the default, `TEST.md`, `SKILL.md`. Its Python-only pieces are ported:
  `repl_skin.py` and `skill_generator.py` get TypeScript equivalents; `setup.py`, pytest and
  `_resolve_cli()` become `package.json`, a TypeScript test runner and an equivalent helper.
- Each departure from HARNESS.md is recorded with its reason; the TypeScript version of the method is
  itself a project output.
- cli-hub accepts non-Python CLIs: its registries list `npm install -g` install commands, so the
  package ships on npm.
