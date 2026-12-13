# Finish: commit on the branch and hand over for review

Commands run in Windows PowerShell 5.1: never use `&&`.

1. Make sure you're not on main:
   ```
   git branch --show-current
   ```
   If it prints `main`, stop and tell the user. Never commit to main.
2. Run the `/check.md` workflow first if it hasn't passed since your last change.
3. Show what changed:
   ```
   git status --short
   git diff --stat
   ```
4. Add only the files you changed for this task, by name. Never use `git add .` or `git add -A`. Never
   add `.env`, anything in `data/`, `.claude/`, or files you didn't touch.
   ```
   git add <file1> <file2>
   ```
5. Commit with a short summary line, then a blank line, then what changed and why:
   ```
   git commit -m "<Area>: <what changed>" -m "<why, and anything the reviewer should check>"
   ```
   Examples of the summary style: `Casino: Roulette, with our own tables`, `Portal: fix chat scrolling`.
6. **Stop here and ask the user:** "Push branch <name> to GitHub?" Only if they say yes:
   ```
   git push -u origin <branch-name>
   ```
7. Give the user the review link:
   `https://github.com/zugg-zugg/PolfwackTV/compare/main...<branch-name>`
   Never merge. The user reviews and merges the pull request.
