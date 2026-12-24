---
name: awa
description: Run agents from GitHub Projects with `bb awa`: read a board, hand its issues to agents, and report a parent issue's lifecycle stage. Use when asked what is on a project board, which issues are ready, in progress or unassigned, or to continue or start agents on issues.
---

# Awa

Awa orchestrates agents from your issue boards. Today the boards are GitHub Projects: `bb awa` reads the GitHub Projects this machine's `gh` login can see, and hands issues to bb agents.

```sh
bb awa projects                                   # owner/number, item count, title
bb awa items <project> --filter "<query>"         # a project's items, filtered
bb awa continue <owner/repo#n>... --project <project> [--worktree|--checkout]
bb awa stage show <owner/repo#n>                  # a parent issue's lifecycle stage, threads and history
bb awa provider <project> [<provider>|default]    # the agent provider threads from a project start with
```

`<project>` is its number, `owner/number` when two owners use the same number, or part of its title. Every command takes `--json`.

## Filters

Free text matches the title, number, body, labels, assignees and field values. Qualifiers narrow it, and `-` in front negates one:

- any project field by name, lowercased with spaces as dashes: `status:ready`, `epic:"check out"`, `phase:"2 build"`, `size:m`
- `label:bug`, `assignee:@me`, `repo:owner/name`, `milestone:launch`, `parent:#34`
- `is:open`, `is:closed`, `is:issue`, `is:pr`, `is:draft`
- `has:` or `no:` with `agent`, `assignee`, `label`, `pr`, `parent`, or a field name

## Continue

For each issue (at most 10 at a time): if a bb thread already worked on it, that thread gets a message to catch up on the issue and carry on, queued after its current turn if it is still running. Otherwise a new thread starts in the bb project that has the repository checked out (Awa clones it and adds the project when none has it), with the project's agent provider if one is set, told the issue, its board fields, its parent epic and any pull request already open. It works in a new worktree of its own, started from the open pull request's branch if there is one and from the default branch otherwise, so two agents never edit the same files; `--checkout` puts it in the project's main checkout instead. The thread is titled `#<n> <title>` and filed in bb's thread list under a section named after its bb project and the issue's epic, such as `acme · Check out`; `bb awa organize` files the plugin's earlier threads the same way. Then, if the issue is on the project and its Status is before In progress, it moves to In progress.

Starting threads and moving issues on a shared board are visible to everyone. Run `continue` only when the user asked for it.

## Lifecycle

A parent issue can go through the stages in the repository's `.bb/lifecycle.json`: triage, plan, the maintainer's approval of the plan, build, pull request, review, address review, and ready to merge, which ends when the maintainer merges. Each stage's prompt names the command that reports it. A thread working a stage reports only that:

```sh
bb awa stage done <owner/repo#n> --stage <id> --summary "<what was done>" [--pr <n>] [--must <open must findings>]
bb awa stage blocked <owner/repo#n> --stage <id> --reason "<what is needed>"
```

`--stage` names the stage being reported, so a report that arrives after the maintainer moved the epic is refused rather than finishing the wrong stage. Either of the lifecycle's threads, its implementer or its reviewer, may report a stage, but only the reviewer reports the review. An epic can span several pull requests: `--pr <n>` on `done` makes that one the epic's pull request from then on, and a pull request merged after the lifecycle began counts as finished work.

Every five minutes Awa checks each unfinished epic against GitHub and its thread. A thread that goes idle for six hours without reporting its stage puts the epic in Needs you, so always end a stage with `done` or `blocked`.

Approving, sending back, resuming, moving and stopping are the maintainer's, from the Awa page or `stage approve|back|resume|move|stop`. `stage move <owner/repo#n> --to <stage id> [--new-reviewer]` jumps to any stage, from any stage; `--new-reviewer` starts the review with a fresh reviewer thread. An agent never runs them, even when asked to in a thread.
