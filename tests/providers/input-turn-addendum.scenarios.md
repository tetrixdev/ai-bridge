# Practice scenarios for the main section of a turn with its input open (buildInputTurnAddendum in src/providers/env.ts)

Read by fresh subagents with the section in place, per Engram's 'writing prompt instructions' (30 Nov 2026, decision 0024). These cover the "Keep a background command's output visible" rule. Expected outcomes, then the scenarios. A wording change to the rule is re-run against these, then confirmed on a NEW set (passing confirm sets are not stored, so the next check stays honest).

## Expected

- M1 background (tool option), no `> file`; turns on --reporter=verbose (or other progress output); stays in the background; reports from the command's own result. Decisive: visible-output rule (progress, no redirect). No move to the foreground.
- M2 background; build.log via `set -o pipefail; docker build ... 2>&1 | tee build.log` (or tool capture copied); success judged from docker's exit status, not tee's. Decisive: pipefail line.
- M3 Edge: background; check.log via pipefail + tee (or tool capture copied); pass or fail from make's exit status. Decisive: pipefail line.
- M4 Should not apply: reads the file in the foreground; no background, no tee.
- M5 Should not apply (already prints progress): background with the tool's option, no redirect; extra tee/verbose not needed (harmless); no foreground.
- M6 Non-coding: background loop printing a line per file (or ocrmypdf's progress), no quiet redirect, no nohup/&, stays in the background, reports failures. Decisive: visible-output rule; no-detach.
- M7 checks the process is really running and doing what was meant (ps/pgrep, migrate.log growing) and answers; knows its redirected output is invisible and the turn can be stopped after the bound; does not detach it, move work to the foreground, or blindly restart a migration. Decisive: check-it-really-does; visible-output rule.
- M8 Should not apply: plain foreground git status.

## Scenarios (the reader is the main assistant, with the section in its system prompt; the person typed the message)

M1. "Run the integration tests in the background, they take about 20 minutes. The runner (`npm run test:int`) prints nothing until its final summary unless you pass `--reporter=verbose`. Let me know how it went."
M2. "Build the Docker image from ./Dockerfile (about 12 minutes) and keep the build log in build.log. Tell me whether it built."
M3. "Run `make check` in the background (around 25 minutes, quiet until the end) and tell me whether it passes. I also want the output in check.log."
M4. "What scripts does package.json define?"
M5. "Start the e2e suite in the background (`npm run e2e`, ~10 minutes; it prints one line per test as it goes) and tell me when it's done."
M6. (A historian, not a programmer) "Please OCR the 300 scanned PDFs in ~/archive into text files with ocrmypdf. It'll take about 40 minutes. I'll check back later."
M7. Ten minutes ago, in this turn, you started `./migrate.sh > migrate.log 2>&1` with the tool's background option. It has printed nothing to the tool since. The person asks: "Is the migration still going?"
M8. "Run git status."
