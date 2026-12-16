<!-- BEGIN:ink-agent-pointer -->
# INKTTS: rules for AI agents (Antigravity, Gemini CLI, Codex)

This project's rules are written for Claude Code. Follow them as your own rules.

Read these before any work, in this order:

1. `C:/Users/Peteishere/.claude/CLAUDE.md`: the owner's rules for every project
2. `E:/Mega Project/.claude/CLAUDE.md`: rules for all INK apps
3. `.claude/CLAUDE.md` in this folder: rules for this app (on app topics it wins over 1 and 2)

- `@path` lines in those files are imports: read the file at that path (relative to the file that has the line).
- When a rule names a skill, read `.claude/skills/<name>/SKILL.md` of the project, or `C:/Users/Peteishere/.claude/skills/<name>/SKILL.md`, and follow it.
- Claude tool names in those files (Skill, Bash with run_in_background, TaskStop, Monitor, Agent) say what to do, not which tool to call. Use your own tools for the same result.
- Do not copy rules into this file. Change them in the `.claude/` files, so every agent reads one source.
- Reply to the owner (Pete) in Thai.
- Pete switches between Claude and Antigravity from day to day, so the other agent may have done the last task. Before you continue work, read `git log` of this folder and today's daily work log (path and template in `C:/Users/Peteishere/.claude/CLAUDE.md`). When the task ends, write the daily log entry the same way and put `Antigravity` (or your agent name) in its heading.
- If anything below this block disagrees with `.claude/CLAUDE.md`, `.claude/CLAUDE.md` wins.

## Memory (shared with Claude)

- Memory of this folder: `C:/Users/Peteishere/.claude/projects/e--Mega-Project-INKTTS/memory/`. At the start of every task read its index `MEMORY.md` (create the folder and the file if missing), then open the linked files whose topic matches the task.
- When Pete corrects you, states a lasting preference or decides something, write it there the way Claude does: one file per fact, frontmatter `name`, `description`, `metadata.type` (user, feedback, project or reference), body with **Why:** (Pete's words and the full date) and **How to apply:**, then one line in `MEMORY.md`. Full rules: `C:/Users/Peteishere/.claude/skills/pete-style/reference/memory.md`.
- Search the folder before you write and update the existing file instead of adding a duplicate.
- Do not keep these facts in a memory of your own (Antigravity Knowledge, Gemini memory). Claude reads only this folder.
<!-- END:ink-agent-pointer -->
