# Check the work

Run these and report the real results. Commands run in Windows PowerShell 5.1: never use `&&`.

1. If you changed any file in `src/portal/public/`, check each changed `.js` file's syntax:
   ```
   node --check src/portal/public/<file>.js
   ```
2. Type-check:
   ```
   npm run typecheck
   ```
   No output after the `tsc` line means it passed.
3. Run the tests:
   ```
   npm test
   ```
   At the end, read the `ℹ pass`, `ℹ fail` and `ℹ skipped` lines. One skipped test is normal: the
   FFmpeg test skips when FFmpeg isn't installed.
4. Report in this form:
   ```
   Syntax: OK (or the file and error)
   Typecheck: passed (or the errors)
   Tests: <pass> passed, <fail> failed, <skipped> skipped
   ```
5. If anything failed, show the first error in full and fix it if it comes from your change. If the
   same check fails twice after fixes, stop and ask the user. Never delete or weaken a test to make it
   pass, and never say something passed without having run it.
