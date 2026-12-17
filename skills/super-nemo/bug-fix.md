# SUPER-NEMO: bug fixes (all modes)

When the request is a defect, fix the cause, not the symptom:
1. Reproduce it first and record the exact command, input and observed vs expected behavior in `task.md`. If it cannot be reproduced, say so and ask before guessing.
2. Capture it in a regression test: the orchestrator writes it in LIGHT; `nemo-tester` writes it in NORMAL/CRITICAL as usual. Prove it fails for the reported reason on `$BASE` (run it against the BASE source snapshot) and passes after the fix; record both results.
3. Trace it to the root cause and record it in one sentence in `task.md` before implementing. Find every caller of the code you change; fix it where all callers route through, not in the one path the report names.
4. The fix is done when that test passes and the existing checks stay green. A fix without a reproduction or a failing-first test is reported as such.
