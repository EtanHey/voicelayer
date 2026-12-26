# Formal receipts

State graphs never outlive a check. `graph_retention.py` deletes each `.dot` after its last read, and everything else when the check succeeds, fails or gets SIGTERM/SIGINT; logs and `run.json` stay. After SIGKILL, the next run of any model in the same worktree clears what the dead run left, and never touches a live run, a linked folder, or a folder without the run's own ownership file. A script that needs the graph runs inside the check: `check-model.py formal/<model> --reader <script>` (see `record-while-processing/check.sh`). Test: `python3 -B formal/test_graph_cleanup.py`.

Before pushing changes to a model or its hashed sources, record local TLC evidence with `python3 -B formal/check-model.py formal/<model> --record`. Integration PRs run the Linux receipt verifier (`python3 -B formal/verify-receipts.py`), checking input freshness, the TLC pin, passing positive checks and exact-property mutant failures; this checks recorded evidence rather than executing TLC or conformance. Main pushes and release tags select every model. Main reuses a matching PR run only when every model passed. Open the integration → main PR as a draft at the start of every release. Legacy runners retain their original check scripts, mutation logic and conformance replays through a receipt adapter; `check-model.py --record` runs each complete original gate before recording the same standard receipt.

## Model jobs on GitHub

The seven checks over 50 measured seconds run alone. The other 22 share one Linux runner. Five Linux jobs run without a parallelism limit. Only speech-queue, record-while-processing and notch-presentation build Swift, each in its own Mac job.

On a PR into main, each Mac job runs for changes in its folder or its checks.json sources. Shared runner, workflow, grouping and recognition changes run all three, as does an uncertain diff. Add the `mac-models` label to run every group on a PR, including an integration PR. The job summary names skipped models. A skipped model prevents reuse of the PR run on main.

Each row in `scripts/formal-groups.json` gives the group, model and measured wall seconds including replays. These are the original fresh-HOME M4 measurements with M1 Pro updates for list delivery, Ask delivery and UI mode switching. Each job gets the sum times 3.6 times 1.5, rounded up to minutes, with a 15-minute minimum (20 for playback liveness).

When adding a model, add its measured row and a matching named step in `.github/workflows/formal.yml`. Add a separate Mac job and update `SWIFT` for Swift builds and `REPLAYS` for a separate conformance script in `scripts/formal_groups.py`. Run `python3 -B scripts/test_formal_groups.py`, `python3 -B scripts/test_formal_routing.py` and `bun test src/__tests__/main-tree-proven.test.ts`. A failed step leaves later checks running. The final step requires a successful result and the matching completion output for each model.
