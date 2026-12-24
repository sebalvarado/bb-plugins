import { z } from "zod";

export const LIFECYCLE_FILE = ".bb/lifecycle.json";

const stageSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/),
  name: z.string().min(1).max(40),
  kind: z.enum(["work", "gate", "review", "address", "end"]),
  actor: z.enum(["implementer", "reviewer", "you"]).optional(),
  requires: z.enum(["pull-request", "merged"]).optional(),
  sendBackTo: z.string().optional(),
  enabled: z.boolean().default(true),
  instructions: z.string().default(""),
});

export const lifecycleSchema = z
  .object({
    field: z.string().min(1).default("Stage"),
    needsYou: z.string().min(1).default("Needs you"),
    reviewRounds: z.number().int().min(1).max(10).default(3),
    workspace: z.enum(["worktree", "project-default"]).default("worktree"),
    parentsOnly: z.boolean().default(true),
    stages: z.array(stageSchema).min(2),
  })
  .superRefine((def, ctx) => {
    const ids = new Set(def.stages.map((s) => s.id));
    if (ids.size !== def.stages.length) ctx.addIssue({ code: "custom", message: "stage ids must be unique" });
    for (const s of def.stages) {
      if (s.sendBackTo !== undefined && !ids.has(s.sendBackTo)) ctx.addIssue({ code: "custom", message: `${s.id}: sendBackTo names no stage` });
      if ((s.kind === "work" || s.kind === "address") && s.actor !== "implementer" && s.actor !== "reviewer") {
        ctx.addIssue({ code: "custom", message: `${s.id}: a ${s.kind} stage needs an agent actor` });
      }
    }
    const reviews = def.stages.filter((s) => s.kind === "review" && s.enabled);
    const addresses = def.stages.filter((s) => s.kind === "address" && s.enabled);
    if (reviews.length > 1 || addresses.length > 1) ctx.addIssue({ code: "custom", message: "at most one review and one address stage" });
    if (reviews.length !== addresses.length) ctx.addIssue({ code: "custom", message: "a review stage needs an address stage, and the reverse" });
    if (reviews.length === 1 && def.stages.indexOf(addresses[0]) !== def.stages.indexOf(reviews[0]) + 1) {
      ctx.addIssue({ code: "custom", message: "the address stage must come right after the review stage" });
    }
  });

export type Lifecycle = z.infer<typeof lifecycleSchema>;
export type Stage = Lifecycle["stages"][number];

export function parseLifecycle(text: string): Lifecycle {
  const result = lifecycleSchema.safeParse(JSON.parse(text));
  if (!result.success) throw new Error(`${LIFECYCLE_FILE} is not valid: ${result.error.issues.map((i) => `${i.path.join(".")} ${i.message}`.trim()).join("; ")}`);
  return result.data;
}

export const NEEDS_YOU = "needs-you";

export interface Entry {
  stage: string;
  at: string;
  note: string;
  by?: "you" | "awa";
}

export interface Run {
  ref: string;
  repo: string;
  number: number;
  title: string;
  projectId: string | null;
  itemId: string | null;
  stage: string;
  stoppedAt: string | null;
  round: number;
  pr: number | null;
  implementer: string | null;
  reviewer: string | null;
  stageStartedAt: string;
  /** Set when the last stage finishes and the lifecycle has no end stage. */
  finishedAt?: string | null;
  history: Entry[];
}

export type Event =
  | { type: "done"; note: string; pr?: number; must?: number; stage?: string }
  | { type: "blocked"; note: string; stage?: string }
  | { type: "approve"; note?: string }
  | { type: "send-back"; note: string }
  | { type: "merged" }
  | { type: "resume"; to?: string; note?: string }
  | { type: "move"; to: string; note?: string; newReviewer?: boolean }
  | { type: "observed"; to: string; note: string; finished?: true }
  | { type: "stop"; note?: string };

export type Action = { type: "send"; actor: "implementer" | "reviewer"; stage: Stage; note: string; from?: "awa" } | { type: "wait"; stage: Stage | null; why: string } | { type: "finished" };

export function stage(def: Lifecycle, id: string): Stage | null {
  return def.stages.find((s) => s.id === id) ?? null;
}

export function enabled(def: Lifecycle): Stage[] {
  return def.stages.filter((s) => s.enabled);
}

function after(def: Lifecycle, id: string): Stage | null {
  const list = enabled(def);
  const index = list.findIndex((s) => s.id === id);
  return index < 0 ? null : (list[index + 1] ?? null);
}

function reviewPair(def: Lifecycle): { review: Stage; address: Stage } | null {
  const review = enabled(def).find((s) => s.kind === "review");
  const address = enabled(def).find((s) => s.kind === "address");
  return review === undefined || address === undefined ? null : { review, address };
}

export function boardOptions(def: Lifecycle): string[] {
  return [...def.stages.map((s) => s.name), def.needsYou];
}

export function stageName(def: Lifecycle, id: string): string {
  return id === NEEDS_YOU ? def.needsYou : (stage(def, id)?.name ?? id);
}

export function begin(def: Lifecycle, base: Omit<Run, "stage" | "stoppedAt" | "round" | "stageStartedAt" | "history">, now: string): { run: Run; action: Action } {
  const first = enabled(def)[0];
  const run: Run = { ...base, stage: first.id, stoppedAt: null, round: 0, stageStartedAt: now, history: [{ stage: first.id, at: now, note: "Lifecycle started" }] };
  return { run, action: enter(run, first, "") };
}

function enter(run: Run, s: Stage, note: string): Action {
  if (s.kind === "end") return { type: "finished" };
  if (s.kind === "gate") return { type: "wait", stage: s, why: s.requires === "merged" ? `waits for you to merge pull request #${run.pr ?? "?"}` : `waits for you at ${s.name}` };
  return { type: "send", actor: s.kind === "review" ? "reviewer" : (s.actor as "implementer" | "reviewer"), stage: s, note };
}

function move(run: Run, to: string, now: string, note: string, by?: Entry["by"]): Run {
  return { ...run, finishedAt: null, stage: to, stoppedAt: to === NEEDS_YOU ? run.stage : null, stageStartedAt: now, history: [...run.history, { stage: to, at: now, note, ...(by === undefined ? {} : { by }) }] };
}

export function authorize(def: Lifecycle, run: Run, event: Event, threadId: string | undefined): void {
  if (threadId === undefined) return;
  if (event.type !== "done" && event.type !== "blocked") {
    throw new Error("Gates are the maintainer's: an agent thread cannot approve, send back, resume, move or stop a stage. Ask the maintainer to do it from Awa.");
  }
  if (event.stage === undefined) {
    throw new Error(`Name the stage you are reporting: --stage <id>, one of ${enabled(def).map((s) => s.id).join(", ")}`);
  }
  const own = [run.implementer, run.reviewer].filter((t) => t !== null);
  if (own.length > 0 && !own.includes(threadId)) throw new Error(`${stageName(def, run.stage)} is reported by this lifecycle's own threads (${own.join(", ")}), not this one`);
  if (event.type === "done" && stage(def, run.stage)?.kind === "review" && threadId !== run.reviewer) {
    throw new Error(run.reviewer === null ? "The review has no reviewer thread yet; only a reviewer reports it" : `Only the reviewer thread, ${run.reviewer}, reports the review`);
  }
}

export function mergedDuring(run: Run, pr: { mergedAt: string | null }): boolean {
  return pr.mergedAt !== null && Date.parse(pr.mergedAt) >= Date.parse(run.history[0]?.at ?? run.stageStartedAt);
}

export function transition(def: Lifecycle, run: Run, event: Event, now: string): { run: Run; action: Action } {
  if (event.type === "stop") throw new Error("Stopping removes the run; it is not a transition");
  if (event.type === "move") {
    const to = stage(def, event.to);
    if (to === null || !to.enabled) throw new Error(`There is no stage "${event.to}" to move to`);
    if (event.newReviewer === true && to.kind !== "review") throw new Error("A new reviewer thread is only for moving to the review stage");
    const base = event.newReviewer === true ? { ...run, reviewer: null } : run;
    const reset = to.kind === "review" || to.kind === "address" ? { ...base, round: 0 } : base;
    const note = event.note?.trim() ?? "";
    const next = move(reset, to.id, now, note === "" ? "Moved by you" : `Moved by you: ${note}`, "you");
    return { run: next, action: enter(next, to, note) };
  }
  if (event.type === "observed") {
    if (event.to === NEEDS_YOU) return { run: move(run, NEEDS_YOU, now, event.note, "awa"), action: { type: "wait", stage: null, why: event.note } };
    const to = stage(def, event.to);
    if (to === null || !to.enabled) throw new Error(`There is no stage "${event.to}" to move to`);
    const next = move(to.kind === "address" ? { ...run, round: 0 } : run, to.id, now, event.note, "awa");
    if (event.finished === true) return { run: { ...next, finishedAt: now }, action: { type: "finished" } };
    const action = enter(next, to, event.note);
    return { run: next, action: action.type === "send" ? { ...action, from: "awa" } : action };
  }
  if ((event.type === "done" || event.type === "blocked") && event.stage !== undefined && event.stage !== run.stage) {
    throw new Error(`${run.ref} is no longer at ${stageName(def, event.stage)}; it is at ${stageName(def, run.stage)}, so this report is out of date`);
  }
  if (run.stage === NEEDS_YOU) {
    if (event.type !== "resume") throw new Error(`${run.ref} is waiting for you; resume it first`);
    const to = stage(def, event.to ?? run.stoppedAt ?? "");
    if (to === null || !to.enabled) throw new Error(`There is no stage "${event.to ?? run.stoppedAt}" to resume at`);
    const reset = to.kind === "review" || to.kind === "address" ? { ...run, round: 0 } : run;
    const next = move(reset, to.id, now, event.note ?? "Resumed", "you");
    return { run: next, action: enter(next, to, event.note ?? "") };
  }
  const current = stage(def, run.stage);
  if (current === null) throw new Error(`${run.ref} is at "${run.stage}", which ${LIFECYCLE_FILE} no longer has; resume it at another stage`);
  if (event.type === "resume") throw new Error(`${run.ref} is not waiting for you`);
  if (current.kind === "end" || isFinished(def, run)) throw new Error(`${run.ref} is finished; move it to another stage to go on`);
  if (event.type === "blocked") {
    const next = move(run, NEEDS_YOU, now, `Blocked at ${current.name}: ${event.note}`);
    return { run: next, action: { type: "wait", stage: null, why: `is blocked at ${current.name}: ${event.note}` } };
  }

  if (current.kind === "gate") {
    if (event.type === "send-back") {
      const back = stage(def, current.sendBackTo ?? "") ?? reviewPair(def)?.address ?? null;
      if (back === null) throw new Error(`${current.name} has nowhere to send back to`);
      const next = move(run, back.id, now, `Sent back: ${event.note}`, "you");
      return { run: next, action: enter(next, back, event.note) };
    }
    if (current.requires === "merged" ? event.type !== "merged" : event.type !== "approve") {
      throw new Error(current.requires === "merged" ? `${current.name} ends when you merge the pull request, not by approval` : `${current.name} waits for your approval`);
    }
  } else if (event.type !== "done") {
    throw new Error(`${current.name} is the agent's to finish; approval and send-back are for your gates`);
  }

  if (event.type === "done" && current.requires === "pull-request" && event.pr === undefined && run.pr === null) {
    throw new Error(`${current.name} must name its pull request: --pr <number>`);
  }
  const withPr = event.type === "done" && event.pr !== undefined ? { ...run, pr: event.pr } : run;
  const note = event.type === "done" || event.type === "approve" ? (event.note ?? "") : "";

  if (current.kind === "review") {
    if (event.type !== "done" || event.must === undefined) throw new Error("A review reports how many must findings it left open: --must <number>");
    const pair = reviewPair(def)!;
    const round = withPr.round + 1;
    if (event.must === 0) {
      const to = after(def, pair.address.id);
      if (to === null) throw new Error("Nothing comes after the review");
      const next = move({ ...withPr, round }, to.id, now, `Review round ${round}: no must findings. ${note}`.trim());
      return { run: next, action: enter(next, to, "") };
    }
    if (round >= def.reviewRounds) {
      const next = move({ ...withPr, round }, NEEDS_YOU, now, `Review round ${round} of ${def.reviewRounds} still has ${event.must} must findings. ${note}`.trim());
      return { run: { ...next, stoppedAt: pair.address.id }, action: { type: "wait", stage: null, why: `still has ${event.must} must findings after ${round} review rounds` } };
    }
    const next = move({ ...withPr, round }, pair.address.id, now, `Review round ${round}: ${event.must} must findings. ${note}`.trim());
    return { run: next, action: enter(next, pair.address, `${event.must} must findings`) };
  }

  if (current.kind === "address") {
    const pair = reviewPair(def)!;
    const next = move(withPr, pair.review.id, now, note || "Findings addressed");
    return { run: next, action: enter(next, pair.review, "") };
  }

  const to = after(def, current.id);
  if (to === null) {
    const next = move(withPr, current.id, now, note);
    return { run: { ...next, finishedAt: now }, action: { type: "finished" } };
  }
  const next = move(withPr, to.id, now, note || (event.type === "merged" ? "Merged" : event.type === "approve" ? "Approved" : "Done"), event.type === "approve" ? "you" : undefined);
  return { run: next, action: enter(next, to, event.type === "approve" ? (event.note ?? "") : "") };
}

const HOUR = 3_600_000;
export const QUIET_AFTER = 6 * HOUR;
export const FAILED_AFTER = HOUR / 2;

export interface Facts {
  issue: { state: string; reason: string | null; closedAt: string | null };
  pr: { state: string; mergedAt: string | null; closedAt: string | null; failedAt: string | null } | null;
  thread: { status: string; lastActiveAt: number } | null;
  mergedMentions: string[];
}

export function isFinished(def: Lifecycle, run: Run): boolean {
  return stage(def, run.stage)?.kind === "end" || (run.finishedAt ?? null) !== null;
}

function enteredAt(run: Run, id: string): number {
  return Date.parse(run.history.filter((e) => e.stage === id).at(-1)?.at ?? run.stageStartedAt);
}

/** The history since the maintainer last acted on the run, or since it began. */
function sinceYou(run: Run): Entry[] {
  return run.history.slice(Math.max(0, run.history.map((e) => e.by).lastIndexOf("you")));
}

export function workingThread(def: Lifecycle, run: Run): { threadId: string | null } | null {
  const current = stage(def, run.stage);
  if (current === null || current.kind === "gate" || current.kind === "end") return null;
  return { threadId: current.kind === "review" || current.actor === "reviewer" ? run.reviewer : run.implementer };
}

export function silence(def: Lifecycle, run: Run, thread: Facts["thread"], now: string): string | null {
  if (workingThread(def, run) === null) return null;
  const name = stageName(def, run.stage);
  const quietFor = Date.parse(now) - Math.max(thread?.lastActiveAt ?? 0, Date.parse(run.stageStartedAt));
  if (thread === null) return quietFor >= FAILED_AFTER ? `${name} has no agent thread working on it` : null;
  if (thread.status === "error") return quietFor >= FAILED_AFTER ? `The agent's thread failed at ${name}` : null;
  if (thread.status !== "idle" || quietFor < QUIET_AFTER) return null;
  return `The agent stopped at ${name} without reporting, ${Math.floor(quietFor / HOUR)} hours ago`;
}

/**
 * What GitHub and bb say happened that the run does not know yet, as the event that catches it up.
 * Only facts newer than the maintainer's last action count, so a move or resume is never undone by an older one.
 */
export function observe(def: Lifecycle, run: Run, facts: Facts, now: string): Event | null {
  const list = enabled(def);
  const at = run.stage === NEEDS_YOU ? run.stoppedAt : run.stage;
  const current = stage(def, at ?? "");
  if (current === null || isFinished(def, run)) return null;
  const recent = sinceYou(run);
  const since = Date.parse(recent[0]?.at ?? run.stageStartedAt);
  const fresh = (time: string | null) => time !== null && Date.parse(time) >= since;
  const { pr, issue } = facts;

  const mergeGate = list.find((s) => s.requires === "merged");
  const afterMerge = mergeGate === undefined ? null : after(def, mergeGate.id);
  if (pr?.state === "MERGED" && mergeGate !== undefined && afterMerge !== null) {
    if (current.id === mergeGate.id && mergedDuring(run, pr)) {
      return run.stage === NEEDS_YOU ? { type: "observed", to: afterMerge.id, note: `Pull request #${run.pr} was merged` } : { type: "merged" };
    }
    const opened = list.findIndex((s) => s.requires === "pull-request");
    const position = list.indexOf(current);
    // At the pull request stage the run may still hold an earlier slice's pull request, merged before this one opens.
    const counts = fresh(pr.mergedAt) && (position > opened || Date.parse(pr.mergedAt!) >= enteredAt(run, current.id));
    if (opened >= 0 && position >= opened && position < list.indexOf(mergeGate) && counts) {
      return { type: "observed", to: afterMerge.id, note: `Pull request #${run.pr} was merged during ${current.name}, before that stage finished; check for anything left open there` };
    }
  }

  // A merge often closes the issue too; past the merge, only a later close says the work is over.
  const pastMerge = mergeGate === undefined ? undefined : recent.find((e) => list.findIndex((s) => s.id === e.stage) > list.indexOf(mergeGate));
  if (issue.state === "CLOSED" && fresh(issue.closedAt) && (pastMerge === undefined || Date.parse(issue.closedAt!) >= Date.parse(pastMerge.at))) {
    const last = list.filter((s) => s.kind === "end").at(-1) ?? list[list.length - 1];
    if (issue.reason === "NOT_PLANNED" || issue.reason === "DUPLICATE") return { type: "stop", note: "The issue was closed on GitHub" };
    return { type: "observed", to: last.id, note: `The issue was closed as completed during ${current.name}`, finished: true };
  }

  if (run.stage === NEEDS_YOU) return null;
  if (pr?.state === "CLOSED" && fresh(pr.closedAt)) {
    return { type: "observed", to: NEEDS_YOU, note: `Pull request #${run.pr} was closed without merging during ${current.name}` };
  }
  if (pr?.state === "OPEN" && current.id === mergeGate?.id && fresh(pr.failedAt)) {
    const address = reviewPair(def)?.address.id;
    const returns = recent.filter((e) => e.by === "awa" && e.stage === address).length;
    if (address === undefined || returns >= def.reviewRounds) return { type: "observed", to: NEEDS_YOU, note: `Pull request #${run.pr} still has failing checks` };
    return { type: "observed", to: address, note: `Pull request #${run.pr} has failing checks. Fix them.` };
  }
  const silent = silence(def, run, facts.thread, now);
  if (silent === null) return null;
  const mentions = facts.mergedMentions.slice(-5).join(", ");
  return { type: "observed", to: NEEDS_YOU, note: mentions === "" ? silent : `${silent}. Merged since then and mentioning this issue: ${mentions}` };
}

export interface Rollup {
  __typename?: string;
  name?: string | null;
  workflowName?: string | null;
  context?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  status?: string | null;
  conclusion?: string | null;
  state?: string | null;
}

/** The newest run of each check, an unfinished one first; GitHub also lists the ones a rerun replaced. */
function latest(rollup: Rollup[]): Rollup[] {
  const newest = new Map<string, Rollup>();
  rollup.forEach((c, i) => {
    const name = c.context ?? c.name;
    const key = name === undefined || name === null ? `unnamed ${i}` : `${c.workflowName ?? ""}/${name}`;
    const known = newest.get(key);
    if (known === undefined || checks([c]) === "pending" || (checks([known]) !== "pending" && (c.startedAt ?? "") >= (known.startedAt ?? ""))) newest.set(key, c);
  });
  return [...newest.values()];
}

/** When the pull request's checks last failed, or null when each failure has a newer run. Stricter than checks(), since it wakes an agent. */
export function failedAt(rollup: Rollup[]): string | null {
  const times = latest(rollup).flatMap((c) => (checks([c]) === "failing" ? [c.completedAt ?? c.startedAt ?? ""] : []));
  return times.filter((t) => t !== "").sort().at(-1) ?? null;
}

export function checks(rollup: Rollup[]): "passing" | "pending" | "failing" {
  let pending = false;
  for (const c of rollup) {
    if (c.__typename === "StatusContext" || (c.state !== undefined && c.status === undefined)) {
      if (c.state === "FAILURE" || c.state === "ERROR") return "failing";
      if (c.state !== "SUCCESS") pending = true;
      continue;
    }
    if (c.status !== "COMPLETED") {
      pending = true;
      continue;
    }
    if (!["SUCCESS", "NEUTRAL", "SKIPPED"].includes(c.conclusion ?? "")) return "failing";
  }
  return pending ? "pending" : "passing";
}

export function stagePrompt(def: Lifecycle, run: Run, s: Stage, note: string, from?: "awa"): string {
  const list = enabled(def);
  const position = list.findIndex((x) => x.id === s.id) + 1;
  const lines = [`Lifecycle of ${run.ref}: ${run.title}`, `Stage ${position} of ${list.length}: ${s.name}`, ""];
  if (s.instructions !== "") lines.push(s.instructions, "");
  if (run.pr !== null) lines.push(`Its pull request is #${run.pr}: gh pr view ${run.pr} -R ${run.repo} --comments`);
  if (s.kind === "review") lines.push(`This is review round ${run.round + 1} of at most ${def.reviewRounds}.`);
  if (from === "awa") lines.push(note);
  else if (s.kind === "address") lines.push(run.round > 0 ? `Address the findings of review round ${run.round}${note === "" ? "" : ` (${note})`}.` : "Address the latest review's findings.");
  if (from !== "awa" && note !== "" && (s.kind !== "address" || run.round === 0)) lines.push(`From the maintainer: ${note}`);
  const needsPr = s.requires === "pull-request" || s.kind === "review" || s.kind === "address";
  const flags = [` --stage ${s.id}`, s.requires === "pull-request" || (needsPr && run.pr === null) ? " --pr <number>" : "", s.kind === "review" ? " --must <open must findings>" : ""].join("");
  lines.push(
    "",
    "When this stage is finished, report it, and the lifecycle hands on the next one:",
    `  bb awa stage done ${run.ref} --summary "<what you did, in a sentence or two>"${flags}`,
    "If you cannot go on without the maintainer, say why instead:",
    `  bb awa stage blocked ${run.ref} --stage ${s.id} --reason "<what you need>"`,
  );
  return lines.join("\n");
}
