## Language: TypeScript

The CLI is written in TypeScript. Ruling by the user in an agent session (2026-11-27): "If
possible, I want our CLI tool to be written in TypeScript."

- CLI-Anything's build guide (`cli-anything-plugin/HARNESS.md`) prescribes Python and Click. Follow
  its layout, `--json` output, `SKILL.md` and test rules, translated to TypeScript.
- cli-hub accepts non-Python CLIs: its registries list `npm install -g` install commands, so the
  package ships on npm.
