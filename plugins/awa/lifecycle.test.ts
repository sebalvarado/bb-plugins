import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { NEEDS_YOU, authorize, begin, boardOptions, checks, enabled, failedAt, mergedDuring, observe, parseLifecycle, stage, stagePrompt, transition, type Event, type Facts, type Run } from "./lifecycle.ts";

const def = parseLifecycle(readFileSync(new URL("./lifecycle.example.json", import.meta.url), "utf8"));
const NOW = "2026-11-14T05:00:00.000Z";

function started(): Run {
  return begin(def, { ref: "example/repo#3", repo: "example/repo", number: 3, title: "Epic: Check out", projectId: "P", itemId: "I", pr: null, implementer: null, reviewer: null }, NOW).run;
}

function walk(run: Run, ...events: Event[]) {
  let result = { run, action: { type: "finished" } as ReturnType<typeof transition>["action"] };
  for (const event of events) result = transition(def, result.run, event, NOW);
  return result;
}

const done = (extra: Partial<Extract<Event, { type: "done" }>> = {}): Event => ({ type: "done", note: "did it", ...extra });

const toReview = () => walk(started(), done(), done(), { type: "approve" }, done(), done({ pr: 40 }));

test("the repository's lifecycle parses, with rollout and monitoring defined but off", () => {
  assert.deepEqual(
    enabled(def).map((s) => s.id),
    ["triage", "plan", "plan-approval", "build", "pull-request", "review", "address", "ready-to-merge", "merged"],
  );
  assert.equal(stage(def, "monitoring")?.enabled, false);
  assert.equal(def.reviewRounds, 3);
  assert.deepEqual(boardOptions(def).slice(-3), ["Rolling out", "Monitoring", "Needs you"]);
});

test("a run starts at triage with the implementer, and plans before it waits for approval", () => {
  const { run, action } = begin(def, { ref: "a/b#1", repo: "a/b", number: 1, title: "t", projectId: null, itemId: null, pr: null, implementer: null, reviewer: null }, NOW);
  assert.equal(run.stage, "triage");
  assert.equal(action.type === "send" && action.actor, "implementer");
  const planned = walk(run, done(), done());
  assert.equal(planned.run.stage, "plan-approval");
  assert.equal(planned.action.type, "wait");
});

test("only the maintainer passes a gate, and sending back returns the note to the plan", () => {
  const atGate = walk(started(), done(), done()).run;
  assert.throws(() => transition(def, atGate, done(), NOW), /waits for your approval/);
  const back = transition(def, atGate, { type: "send-back", note: "split the second slice" }, NOW);
  assert.equal(back.run.stage, "plan");
  assert.equal(back.action.type === "send" && back.action.note, "split the second slice");
  assert.equal(transition(def, atGate, { type: "approve" }, NOW).run.stage, "build");
});

test("an agent stage refuses approval, and the pull request stage must name its pull request", () => {
  const building = walk(started(), done(), done(), { type: "approve" }).run;
  assert.throws(() => transition(def, building, { type: "approve" }, NOW), /agent's to finish/);
  const atPr = transition(def, building, done(), NOW).run;
  assert.throws(() => transition(def, atPr, done(), NOW), /--pr/);
  const review = transition(def, atPr, done({ pr: 40 }), NOW);
  assert.equal(review.run.pr, 40);
  assert.equal(review.run.stage, "review");
  assert.equal(review.action.type === "send" && review.action.actor, "reviewer");
});

test("must findings loop through address review until a round has none", () => {
  const atReview = toReview().run;
  assert.throws(() => transition(def, atReview, done(), NOW), /--must/);
  const first = transition(def, atReview, done({ must: 2 }), NOW);
  assert.equal(first.run.stage, "address");
  assert.equal(first.run.round, 1);
  assert.equal(first.action.type === "send" && first.action.actor, "implementer");
  const second = walk(first.run, done(), done({ must: 0 }));
  assert.equal(second.run.stage, "ready-to-merge");
  assert.equal(second.run.round, 2);
  assert.equal(second.action.type, "wait");
});

test("after the last review round with must findings it stops for the maintainer, who can resume it", () => {
  const stuck = walk(toReview().run, done({ must: 1 }), done(), done({ must: 1 }), done(), done({ must: 1 }));
  assert.equal(stuck.run.stage, NEEDS_YOU);
  assert.equal(stuck.run.stoppedAt, "address");
  assert.equal(stuck.run.round, 3);
  assert.throws(() => transition(def, stuck.run, done(), NOW), /resume it first/);
  const resumed = transition(def, stuck.run, { type: "resume", note: "the reviewer is wrong about finding 2" }, NOW);
  assert.equal(resumed.run.stage, "address");
  assert.equal(resumed.run.round, 0);
});

test("ready to merge ends only with the merge, and sending it back reopens the findings", () => {
  const ready = walk(toReview().run, done({ must: 0 })).run;
  assert.equal(ready.stage, "ready-to-merge");
  assert.throws(() => transition(def, ready, { type: "approve" }, NOW), /when you merge/);
  const merged = transition(def, ready, { type: "merged" }, NOW);
  assert.equal(merged.run.stage, "merged");
  assert.equal(merged.action.type, "finished");
  assert.equal(transition(def, ready, { type: "send-back", note: "rename the table" }, NOW).run.stage, "address");
});

test("a blocked agent stops the run where it was, and resuming picks that stage up again", () => {
  const blocked = transition(def, started(), { type: "blocked", note: "which provider goes first?" }, NOW);
  assert.equal(blocked.run.stage, NEEDS_YOU);
  assert.equal(blocked.run.stoppedAt, "triage");
  assert.match(blocked.run.history.at(-1)!.note, /which provider goes first/);
  assert.equal(transition(def, blocked.run, { type: "resume" }, NOW).run.stage, "triage");
  assert.throws(() => transition(def, blocked.run, { type: "resume", to: "monitoring" }, NOW), /no stage/);
});

test("pull request checks pass only when every check has finished well", () => {
  assert.equal(checks([]), "passing");
  assert.equal(checks([{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }, { __typename: "CheckRun", status: "COMPLETED", conclusion: "SKIPPED" }]), "passing");
  assert.equal(checks([{ __typename: "CheckRun", status: "IN_PROGRESS", conclusion: null }]), "pending");
  assert.equal(checks([{ __typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE" }, { __typename: "CheckRun", status: "QUEUED" }]), "failing");
  assert.equal(checks([{ __typename: "StatusContext", state: "PENDING" }]), "pending");
  assert.equal(checks([{ __typename: "StatusContext", state: "ERROR" }]), "failing");
});

test("each stage's prompt carries its instructions and the exact command to report it", () => {
  const run = started();
  const atPr = walk(run, done(), done(), { type: "approve" }, done()).run;
  const prompt = stagePrompt(def, atPr, stage(def, "pull-request")!, "");
  assert.match(prompt, /^Lifecycle of example\/repo#3: Epic: Check out\nStage 5 of 9: Pull request/);
  assert.match(prompt, /epic-tracking and pr-description-writer/);
  assert.match(prompt, /stage done example\/repo#3 --summary "[^"]+" --stage pull-request --pr <number>/);
  const review = stagePrompt(def, { ...atPr, pr: 40 }, stage(def, "review")!, "");
  assert.match(review, /review round 1 of at most 3/);
  assert.match(review, /--must <open must findings>/);
  assert.match(review, /gh pr view 40 -R example\/repo --comments/);
});

test("a lifecycle file that breaks the review loop's shape is refused", () => {
  const broken = JSON.parse(JSON.stringify(def));
  broken.stages = broken.stages.filter((s: { id: string }) => s.id !== "address");
  assert.throws(() => parseLifecycle(JSON.stringify(broken)), /review stage needs an address stage/);
  const noActor = JSON.parse(JSON.stringify(def));
  delete noActor.stages[0].actor;
  assert.throws(() => parseLifecycle(JSON.stringify(noActor)), /needs an agent actor/);
});

test("the maintainer moves a run to any stage, from Needs you or from a gate, and a review starts its rounds again", () => {
  const blocked = transition(def, toReview().run, { type: "blocked", note: "waiting on a decision" }, NOW).run;
  assert.equal(blocked.stage, NEEDS_YOU);
  const moved = transition(def, blocked, { type: "move", to: "ready-to-merge", note: "fixes in #41" }, NOW);
  assert.equal(moved.run.stage, "ready-to-merge");
  assert.equal(moved.run.stoppedAt, null);
  assert.equal(moved.action.type, "wait");
  assert.match(moved.run.history.at(-1)!.note, /Moved by you: fixes in #41/);
  const atGate = walk(started(), done(), done()).run;
  const back = transition(def, atGate, { type: "move", to: "triage" }, NOW);
  assert.equal(back.run.stage, "triage");
  assert.equal(back.action.type === "send" && back.action.actor, "implementer");
  const again = transition(def, { ...toReview().run, round: 2 }, { type: "move", to: "review" }, NOW);
  assert.equal(again.run.round, 0);
  assert.equal(again.action.type === "send" && again.action.actor, "reviewer");
  assert.throws(() => transition(def, atGate, { type: "move", to: "monitoring" }, NOW), /no stage "monitoring"/);
});

test("a later pull request replaces the run's one when a stage names it", () => {
  const review = toReview().run;
  assert.equal(review.pr, 40);
  assert.equal(transition(def, review, done({ pr: 52, must: 0 }), NOW).run.pr, 52);
});

test("no agent thread passes a gate; either own thread reports, but only the reviewer reports the review", () => {
  const review = { ...toReview().run, implementer: "thr_impl", reviewer: "thr_rev" };
  for (const threadId of ["thr_impl", "thr_rev", "thr_other"]) {
    assert.throws(() => authorize(def, review, { type: "move", to: "build" }, threadId), /Gates are the maintainer's/);
    assert.throws(() => authorize(def, review, { type: "approve" }, threadId), /Gates are the maintainer's/);
    assert.throws(() => authorize(def, review, { type: "stop" }, threadId), /Gates are the maintainer's/);
  }
  assert.doesNotThrow(() => authorize(def, review, { type: "move", to: "build" }, undefined));
  assert.doesNotThrow(() => authorize(def, review, done({ must: 0 }), undefined));
  assert.doesNotThrow(() => authorize(def, review, done({ must: 0, stage: "review" }), "thr_rev"));
  assert.throws(() => authorize(def, review, done({ must: 0 }), "thr_rev"), /--stage <id>/);
  assert.throws(() => authorize(def, review, done({ must: 0, stage: "review" }), "thr_impl"), /Only the reviewer/);
  assert.throws(() => authorize(def, { ...review, reviewer: null }, done({ must: 0, stage: "review" }), "thr_impl"), /no reviewer thread yet/);
  assert.doesNotThrow(() => authorize(def, review, { type: "blocked", note: "stuck", stage: "review" }, "thr_impl"));
  assert.throws(() => authorize(def, review, { type: "blocked", note: "stuck", stage: "review" }, "thr_other"), /own threads/);
  assert.doesNotThrow(() => authorize(def, { ...review, stage: "build" }, done({ stage: "build" }), "thr_rev"));
});

test("a report names its stage, a late one is refused, and a finished run takes no report", () => {
  const review = toReview().run;
  assert.throws(() => transition(def, review, done({ stage: "address" }), NOW), /no longer at Address review/);
  assert.equal(transition(def, review, done({ stage: "review", must: 0 }), NOW).run.stage, "ready-to-merge");
  const finished = transition(def, review, { type: "move", to: "merged" }, NOW).run;
  assert.throws(() => transition(def, finished, done(), NOW), /is finished/);
  assert.equal(transition(def, finished, { type: "move", to: "build" }, NOW).run.stage, "build");
});

test("a new reviewer is only for the review stage, and clears the old one", () => {
  const atAddress = { ...transition(def, toReview().run, done({ must: 2 }), NOW).run, reviewer: "thr_rev" };
  assert.equal(transition(def, atAddress, { type: "move", to: "review", newReviewer: true }, NOW).run.reviewer, null);
  assert.equal(transition(def, atAddress, { type: "move", to: "review" }, NOW).run.reviewer, "thr_rev");
  assert.throws(() => transition(def, atAddress, { type: "move", to: "build", newReviewer: true }, NOW), /only for moving to the review stage/);
});

test("a merged pull request counts only if it was merged after the lifecycle began", () => {
  const run = started();
  assert.equal(mergedDuring(run, { mergedAt: "2026-11-15T00:00:00Z" }), true);
  assert.equal(mergedDuring(run, { mergedAt: "2026-11-01T00:00:00Z" }), false);
  assert.equal(mergedDuring(run, { mergedAt: null }), false);
});

test("a moved-to address stage asks for the latest review and passes on the maintainer's note", () => {
  const moved = transition(def, toReview().run, { type: "move", to: "address", note: "fix the passkey finding" }, NOW);
  const prompt = stagePrompt(def, moved.run, stage(def, "address")!, "fix the passkey finding");
  assert.match(prompt, /Address the latest review's findings\./);
  assert.match(prompt, /From the maintainer: fix the passkey finding/);
  assert.match(prompt, /--stage address/);
});

const LATER = "2026-11-14T06:00:00.000Z";
const DAY_AFTER = "2026-11-15T05:00:00.000Z";
const working = { status: "active", lastActiveAt: Date.parse(NOW) };
const facts = (extra: Partial<Facts> = {}): Facts => ({ issue: { state: "OPEN", reason: null, closedAt: null }, pr: null, thread: working, mergedMentions: [], ...extra });
const pull = (extra: Partial<NonNullable<Facts["pr"]>> = {}) => ({ state: "OPEN", mergedAt: null, closedAt: null, failedAt: null, ...extra });
const merged = pull({ state: "MERGED", mergedAt: LATER, closedAt: LATER });
const see = (run: Run, f: Facts, now = LATER) => {
  const event = observe(def, run, f, now);
  return event === null || event.type === "stop" ? event : transition(def, run, event, now).run;
};

test("nothing new on GitHub or in the thread leaves the run alone", () => {
  assert.equal(see(started(), facts()), null);
  assert.equal(see(toReview().run, facts({ pr: pull({ failedAt: LATER }) })), null);
});

test("a merge during review or address moves the run past the merge and says what was cut short", () => {
  const address = walk(toReview().run, done({ must: 2 })).run;
  for (const run of [toReview().run, address, transition(def, address, { type: "blocked", note: "stuck" }, NOW).run]) {
    const next = see(run, facts({ pr: merged })) as Run;
    assert.equal(next.stage, "merged");
    assert.match(next.history.at(-1)!.note, /#40 was merged during (Review|Address review), before that stage finished/);
  }
  assert.deepEqual(observe(def, walk(toReview().run, done({ must: 0 })).run, facts({ pr: merged }), LATER), { type: "merged" });
});

test("a merge older than the stage, or while still building, does not undo the maintainer's move", () => {
  const again = transition(def, toReview().run, { type: "move", to: "review" }, DAY_AFTER).run;
  assert.equal(see(again, facts({ pr: merged }), DAY_AFTER), null);
  const building = transition(def, toReview().run, { type: "move", to: "build" }, NOW).run;
  assert.equal(see(building, facts({ pr: merged })), null);
});

test("a closed issue finishes the run, or stops it when it is not planned", () => {
  const closed = (reason: string) => facts({ issue: { state: "CLOSED", reason, closedAt: LATER } });
  assert.equal((see(started(), closed("COMPLETED")) as Run).stage, "merged");
  assert.equal((see(started(), closed("NOT_PLANNED")) as Event).type, "stop");
});

test("a pull request closed without merging needs the maintainer, once", () => {
  const closed = facts({ pr: pull({ state: "CLOSED", closedAt: LATER }) });
  const stopped = see(toReview().run, closed) as Run;
  assert.equal(stopped.stage, NEEDS_YOU);
  assert.equal(stopped.stoppedAt, "review");
  assert.equal(see(stopped, closed), null);
  assert.equal(see(transition(def, stopped, { type: "resume" }, DAY_AFTER).run, closed, DAY_AFTER), null);
});

test("failing checks at ready to merge go back to the implementer in Awa's name", () => {
  const ready = walk(toReview().run, done({ must: 0 })).run;
  const event = observe(def, ready, facts({ pr: pull({ failedAt: LATER }) }), LATER)!;
  const { run, action } = transition(def, ready, event, LATER);
  assert.equal(run.stage, "address");
  assert.ok(action.type === "send" && action.from === "awa");
  const prompt = stagePrompt(def, run, action.stage, action.note, action.from);
  assert.match(prompt, /Pull request #40 has failing checks\. Fix them\./);
  assert.doesNotMatch(prompt, /From the maintainer|Address the latest review's/);
});

test("an agent that failed or went quiet needs the maintainer, with what merged meanwhile", () => {
  const building = walk(started(), done(), done(), { type: "approve" }).run;
  const idle = { status: "idle", lastActiveAt: Date.parse(NOW) };
  assert.equal(see(building, facts({ thread: idle })), null);
  const quiet = see(building, facts({ thread: idle, mergedMentions: ["#228", "#230"] }), DAY_AFTER) as Run;
  assert.equal(quiet.stage, NEEDS_YOU);
  assert.match(quiet.history.at(-1)!.note, /stopped at Build without reporting, 24 hours ago\. .*#228, #230/);
  assert.equal(see(building, facts({ thread: working }), DAY_AFTER), null);
  assert.match((see(building, facts({ thread: { ...idle, status: "error" } })) as Run).history.at(-1)!.note, /thread failed at Build/);
  assert.match((see(building, facts({ thread: null })) as Run).history.at(-1)!.note, /no agent thread/);
  const gate = walk(started(), done(), done()).run;
  assert.equal(see(gate, facts({ thread: null }), DAY_AFTER), null);
});

test("a merge just before the agent's report still counts", () => {
  const address = walk(toReview().run, done({ must: 2 })).run;
  const reported = transition(def, address, done(), "2026-11-14T06:02:00.000Z").run;
  assert.equal(reported.stage, "review");
  assert.equal((see(reported, facts({ pr: merged }), "2026-11-14T06:05:00.000Z") as Run).stage, "merged");
});

test("failing checks older than the maintainer's move do not undo it, and returns are capped", () => {
  const failing = facts({ pr: pull({ failedAt: LATER }) });
  const accepted = transition(def, toReview().run, { type: "move", to: "ready-to-merge" }, DAY_AFTER).run;
  assert.equal(see(accepted, failing, DAY_AFTER), null);
  let run = walk(toReview().run, done({ must: 0 })).run;
  for (let i = 0; i < def.reviewRounds; i++) {
    run = see(run, failing) as Run;
    assert.equal(run.stage, "address");
    run = walk(run, done(), done({ must: 0 })).run;
  }
  assert.equal((see(run, failing) as Run).stage, NEEDS_YOU);
});

test("a rerun replaces the failed check it repeats", () => {
  const run = (conclusion: string, at: string) => ({ __typename: "CheckRun", name: "test", workflowName: "ci", status: "COMPLETED", conclusion, startedAt: at, completedAt: at });
  assert.equal(failedAt([run("FAILURE", NOW), run("SUCCESS", LATER)]), null);
  assert.equal(failedAt([{ ...run("FAILURE", NOW) }, { ...run("", ""), status: "QUEUED", startedAt: null }]), null);
  assert.equal(checks([run("SUCCESS", LATER), run("FAILURE", NOW)]), "failing");
  assert.equal(failedAt([run("SUCCESS", NOW), run("FAILURE", LATER)]), LATER);
});

test("a merge that also closes the issue still goes through the stages after it", () => {
  const long = withRollout();
  const both = facts({ pr: merged, issue: { state: "CLOSED", reason: "COMPLETED", closedAt: LATER } });
  const at = "2026-11-14T06:05:00.000Z";
  const run = transition(long, toReview().run, observe(long, toReview().run, both, at)!, at).run;
  assert.equal(run.stage, "merged");
  assert.equal(run.finishedAt, null);
  assert.equal(observe(long, run, both, at), null);
  assert.equal(observe(long, { ...run, history: [...run.history, { stage: "rolling-out", at, note: "" }], stage: "rolling-out" }, both, at), null);
});

test("an earlier slice's merge does not finish the run while the next slice's pull request opens", () => {
  const building = transition(def, toReview().run, { type: "move", to: "build" }, NOW).run;
  const opening = transition(def, building, done(), "2026-11-14T07:00:00.000Z").run;
  assert.equal(opening.stage, "pull-request");
  assert.equal(opening.pr, 40);
  assert.match(stagePrompt(def, opening, stage(def, "pull-request")!, ""), /--pr <number>/);
  assert.equal(see(opening, facts({ pr: merged }), "2026-11-14T07:05:00.000Z"), null);
});

function withRollout() {
  const open = JSON.parse(JSON.stringify(def));
  for (const s of open.stages) {
    if (s.id === "merged") Object.assign(s, { kind: "work", actor: "implementer" });
    if (s.id === "monitoring" || s.id === "rolling-out") s.enabled = true;
  }
  return parseLifecycle(JSON.stringify(open));
}

test("without an end stage, the last stage's report finishes the run and it is left alone", () => {
  const long = withRollout();
  const monitoring = transition(long, toReview().run, { type: "move", to: "monitoring" }, NOW).run;
  const finished = transition(long, monitoring, done(), NOW).run;
  assert.equal(finished.finishedAt, NOW);
  assert.equal(observe(long, finished, facts({ thread: null }), DAY_AFTER), null);
  assert.equal(transition(long, finished, { type: "move", to: "build" }, NOW).run.finishedAt, null);
  const closed = observe(long, monitoring, facts({ issue: { state: "CLOSED", reason: "COMPLETED", closedAt: LATER } }), LATER)!;
  assert.equal(transition(long, monitoring, closed, LATER).run.finishedAt, LATER);
});
