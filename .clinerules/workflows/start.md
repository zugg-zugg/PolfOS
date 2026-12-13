# Start a task on a new branch

Run these steps in order. Commands run in Windows PowerShell 5.1: never use `&&`.

1. Ask the user what the task is if they haven't said. Pick a short branch name for it, in lowercase
   words joined by hyphens, such as `casino-roulette` or `portal-chat-fix`.
2. Check for unfinished work:
   ```
   git status --short
   ```
   If any file is listed apart from `.claude/`, stop. Show the list and ask the user what to do with
   it. Don't stash, commit or delete anything yourself.
3. Get the latest main:
   ```
   git switch main
   git pull --ff-only
   ```
   If the pull fails, stop and show the error.
4. Create the branch:
   ```
   git switch -c <branch-name>
   ```
5. Tell the user the branch name. In one or two sentences, say which files you expect to change.
   For a new casino game, use the `add-casino-game` skill.
