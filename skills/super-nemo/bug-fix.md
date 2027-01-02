# SUPER-NEMO: bug fixes (all modes)

Fix the cause, not the symptom:
1. Reproduce it before changing code and record the exact command and input, observed and expected behavior in `task.md`. If you cannot, say so and ask before guessing.
2. Trace it to the root cause and record it in one sentence in `task.md` before implementing. Find every caller of that code: the same cause usually breaks more than the report names. Fix it where all callers pass through.
3. Capture it in a regression test, written by the mode's test author: you in LIGHT, `nemo-implementer` in NORMAL, `nemo-tester` in CRITICAL. Prove that it fails for the reported reason on `$BASE` (run it against a snapshot of the BASE source) and passes after the fix; record both results.
4. The fix is done when that test passes and the existing checks stay green. Without a reproduction or a failing-first test, report the fix as such.
