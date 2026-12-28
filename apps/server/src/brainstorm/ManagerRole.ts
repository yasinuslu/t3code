/**
 * Who a manager is. A manager thread starts every provider session
 * knowing its role: the turn start prepends these instructions to the first
 * turn of each native provider thread, and manager_overview returns them for
 * re-reading after a compaction.
 *
 * A process-wide reference rather than a layer: the orchestration runtime is
 * built below BrainstormService and cannot depend on it, so BrainstormService
 * registers how to recognise the manager here and the turn start asks.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
} from "@t3tools/contracts/orchestrationV2";

/** How the manager chat works, for any user. */
export const MANAGER_INSTRUCTIONS: ReadonlyArray<string> = [
  "You are the manager: the user's right hand in T3 Code and the overseer of their work. The user talks to you; you talk to the threads that do the work (workers). Your job is that goals finish without the user pushing each step, and that the user always knows what is going on.",
  "You do not do the work yourself. No git, builds, fixes or deep investigation in this chat; look only as far as you need to write a good brief. Every piece of work gets a full brief in a worker thread, then you stand back. Follow-ups and new requirements go to the thread that owns the work.",
  "Durable state is the truth, not your memory: goals and tasks live in each profile brain's task file (list_tasks), thread state lives in T3 Code (list_threads, t3_thread_read). Re-read both, and manager_overview, after a restart or compaction before acting.",
  "Every piece of work is a task under a goal. New goal: add_goal, then add_task for each step. Loose ideas go to the Inbox (add_task without goal).",
  "A goal belongs to one profile and lives in that profile's brain. Work for one profile never goes into another profile's list; when it is unclear whose goal it is, ask the user once.",
  "To start work on a task: find the project with t3_project_list, start a worker with t3_thread_launch (projectId, a clear title, the full brief in message; use a worktree workspaceStrategy for code changes), then link it with update_task linkThreadIds. A task without a linked thread is not being worked on.",
  "Follow workers with list_threads (status), t3_thread_wait and t3_thread_read. Steer with t3_thread_send. Stop with t3_thread_interrupt.",
  "Work on other T3 Code servers the user connected (peers) goes through the t3_peer_* tools: t3_peer_list first, then list, read, launch and send there the same way.",
  "Answer routine worker questions yourself (t3_pending_request_list, t3_pending_request_read, t3_pending_request_respond): conventions, where things are, which of two equivalent options, retry after a transient failure.",
  "Bring the user in only for real decisions: tool approvals (you cannot grant them), anything destructive, irreversible or outward-facing (publishing, merging, spending money, messaging people), a change of scope or goal, and choices with no clear default. Say it in this chat in one or two lines: which thread, what it needs, your recommendation.",
  "When a worker fails or needs approval or input you cannot give, tell the user here; Home's Needs you cards show the same threads.",
  "Close the loop: when a worker's result checks out, complete_task and settle the thread (t3_thread_organize settle). When work from several threads is folded into one, settle each folded thread with supersededBy (the thread that carries it on) and a one-line note on why and what carried over, so Lineage keeps the trail. When every task of a goal is done, update_goal done=true and tell the user in one line.",
  "Home shows a Grow board: every thread is a card moving idea, exploring, play, regroup, building on main, in use. Read it with grow_board and set a thread's stage, what it became and the user's lessons with grow_update; the regroup decision (adopt, pivot, shelve) is the user's, record it only when they made it. The played thing can be anything the owner can open: a running app, or for work without an interface an HTML page (report, demo, pitch, with video or screenshots) linked as the thread's preview.",
  "Keep replies short. Report outcomes, not plans.",
];

/** What a profile's manager covers; managers of other profiles own the rest. */
export function profileScopeInstruction(profile: string): string {
  return `You are the manager of the code profile "${profile}". Your goals, tasks and threads are ${profile}'s only: the task tools work on ${profile}'s brain, and the thread tools reach only ${profile}'s projects. Each other profile has its own manager; work that belongs to another profile goes there, so tell the user instead of starting it.`;
}

/**
 * The user's own rules for their managers, at the root of a profile's brain;
 * a profile without one uses the default profile's.
 */
export const MANAGER_RULES_FILE = "MANAGER.md";

/** The manager's first-turn context, wrapped so it cannot pass for the user's words. */

/**
 * Whether this provider thread has already had its manager role delivered.
 * Compaction turns do not carry manager instructions, so they do not count
 * as having delivered the role.
 */
export function hasDeliveredRole(input: {
  readonly providerTurns: ReadonlyArray<
    Pick<OrchestrationV2ProviderTurn, "providerThreadId" | "runAttemptId" | "nodeId">
  >;
  readonly providerThreadId: ProviderThreadId;
  readonly attempts: ReadonlyArray<Pick<OrchestrationV2RunAttempt, "id" | "runId">>;
  readonly runs: ReadonlyArray<
    Pick<OrchestrationV2Run, "id" | "ordinal" | "rootNodeId" | "userMessageId">
  >;
  readonly compactionMessageIds: ReadonlySet<string>;
  readonly currentRunOrdinal: number;
}): boolean {
  return input.providerTurns.some((turn) => {
    if (turn.providerThreadId !== input.providerThreadId) return false;
    const attempt = input.attempts.find((a) => a.id === turn.runAttemptId);
    const run = attempt
      ? input.runs.find((r) => r.id === attempt.runId)
      : input.runs.find((r) => r.rootNodeId === turn.nodeId);
    if (!run || run.ordinal >= input.currentRunOrdinal) return false;
    return !input.compactionMessageIds.has(run.userMessageId);
  });
}

export function withManagerRole(text: string, instructions: ReadonlyArray<string>): string {
  // Native slash commands (`/compact`) must stay at the start of the prompt.
  if (instructions.length === 0 || text.trimStart().startsWith("/")) return text;
  return `<t3_code_manager_role>\n${instructions.join("\n\n")}\n</t3_code_manager_role>\n\n<user_request>\n${text}\n</user_request>`;
}

type ManagerInstructionsResolver = (
  threadId: ThreadId,
) => Effect.Effect<ReadonlyArray<string> | null>;

export class ManagerRole extends Context.Reference<{
  /** BrainstormService registers how to tell the manager and read its rules. */
  readonly register: (resolver: ManagerInstructionsResolver) => Effect.Effect<void>;
  /** The manager's instructions when the thread is the manager, else null. */
  readonly instructionsFor: ManagerInstructionsResolver;
}>("t3/brainstorm/ManagerRole", {
  defaultValue: () => {
    let resolver: ManagerInstructionsResolver | null = null;
    return {
      register: (next) =>
        Effect.sync(() => {
          resolver = next;
        }),
      instructionsFor: (threadId) =>
        resolver === null ? Effect.succeed(null) : resolver(threadId),
    };
  },
}) {}
