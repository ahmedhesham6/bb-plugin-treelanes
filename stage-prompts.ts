import type { StageId } from "./workflow";

export const DELIVERY_SKILL_INSTRUCTION = "Use /delivery. Read its current files: `bb skill list` prints each skill's ID, and `bb skill show <id> [--path <relative-file>]` takes that ID, not the name. Cached copies may be old.";

export const IMPLEMENTATION_GUIDE = "Use /ponytail with the stage skill (full unless changed or stopped). Read what this task needs; deliver the smallest correct change through its required checks.";

export const DEFAULT_STAGE_PROMPTS = {
  tdd: "Implement the saved step through the accepted test interfaces.",
  quality: "Review the task diff and fix valid findings within scope.",
  simplify: "Reduce needless code in the task diff and preserve behavior.",
  pr: "/babysit-pr Push the task PR and fixes. Monitor checks and comments; repeat until required checks are green and actionable threads are resolved. Leave merge to the user.",
} as const;

const STAGE_SKILLS: Partial<Record<StageId, string>> = {
  design: "/grilling", tdd: "the tdd skill", quality: "the thermo-nuclear-code-quality-review skill",
  simplify: "the simplify skill", pr: "/babysit-pr", review: "/code-review",
};
const OLD_PR_STOP_INSTRUCTION = "If a required check cannot pass, stop and report the blocker without opening a pull request.";
const TDD_STEP_INSTRUCTION = "TDD: Reuse coverage; add tests for distinct behavior or likely regressions. Wording-only or low-impact edits need existing checks, not new tests. Avoid prompt/skill string checks and snapshots. Review the full diff, including uncommitted work. If tests/fixtures exceed 50% of changed lines, trim low-value cases and explain retained coverage; keep real-risk tests. Run required checks. Add no report file.";

export function buildStagePrompt(input: {
  stage: StageId; prompt: string; environmentId: string;
  stageUpdatedAt?: number; taskRevision: number;
  activeStepId?: string | null; previousThreadId: string; team?: string[]; parallelStepIds?: string[];
}): string {
  const { prompt, team, ...assignment } = input;
  const stagePrompt = (input.stage === "pr" ? prompt.replace(OLD_PR_STOP_INSTRUCTION, "") : prompt).trim();
  const skill = STAGE_SKILLS[input.stage];
  return [
    DELIVERY_SKILL_INSTRUCTION,
    skill && !stagePrompt.startsWith(`${skill} `) ? `Use ${skill}.` : "",
    stagePrompt,
    ["tdd", "quality", "simplify"].includes(input.stage) ? IMPLEMENTATION_GUIDE : "",
    input.stage === "tdd" ? TDD_STEP_INSTRUCTION : "",
    input.stage === "pr" ? "Before PR actions, read /delivery's references/pr-watch.md. Write a new PR description with /show-me. Then continue /babysit-pr; publishing the description does not end PR Watch." : "",
    team?.length ? `You lead a team on this step. The board starts ${team.length === 1 ? "this member" : `these ${team.length} members`} now: ${team.slice(0, 40).join(", ")}${team.length > 40 ? ", and more" : ""}. Read /delivery's references/team.md. Do not do their work.` : "",
    "Read treelanes_get_context. Follow the saved task and activeStep; load execution.selectedSkills and use the exact requiredChecks. Fresh context governs the work.",
    input.parallelStepIds?.length ? "Your step is in a Parallel Group: the parallelStepIds run now in this same worktree, each with its own worker. Fresh context lists them in parallelSteps. Agree with them who edits which files: treelanes_message to `all`, `lead` (the Stage Owner) or a step ID. Do your own step only and submit its own receipt after the files settle; a later file change makes it stale." : "",
    `Assignment: ${JSON.stringify(assignment)}`,
  ].filter(Boolean).join("\n");
}
