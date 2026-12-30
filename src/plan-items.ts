/** Plan and todo lists in one shape for every provider. */
import { isRecord, normalizeSummary } from "./internal.js";
import type { ToolPlanItem, ToolUseInfo } from "./types.js";

/** "N/M steps completed", which every provider's plans are summed up as. */
export function planCompletionSummary(planItems: readonly { status: string }[]): string {
  const completed = planItems.filter((item) => item.status === "completed").length;
  return `${completed}/${planItems.length} steps completed`;
}

export function planToolUse(callId: string, planItems: ToolPlanItem[], input: Record<string, unknown>): ToolUseInfo {
  return { callId, name: "TodoWrite", summary: planCompletionSummary(planItems), planItems, input };
}

/** A call of an agent's to-do tool as the plan it writes, for the agents whose
 * tool takes `todos`. Undefined without a list that can be read, and for a call
 * that merges into the list the agent has, which is not the whole plan. The
 * call then keeps the agent's own name. */
export function todoToolUse(callId: string, input: Record<string, unknown> | undefined): ToolUseInfo | undefined {
  if (!input || input.merge === true) return undefined;
  const items = toPlanItems(input.todos, (todo) => planItem(todo.content, todo.status));
  return items && planToolUse(callId, items, input);
}

/** Normalize a provider plan/todo status into snake_case: camelCase
 * ("inProgress") and spaced ("in progress") forms both become "in_progress". */
function normalizePlanStatus(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const status = value.trim();
  if (!status) return undefined;
  return status
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/\s+/g, "_");
}

/** One plan item from a provider's raw text and status, or undefined unless
 * both are present. */
export function planItem(text: unknown, status: unknown): ToolPlanItem | undefined {
  const itemText = normalizeSummary(text);
  const itemStatus = normalizePlanStatus(status);
  return itemText && itemStatus ? { text: itemText, status: itemStatus } : undefined;
}

/** A provider's plan/todo list as plan items, each made by `toItem` from the
 * provider's own fields. A malformed entry voids the whole list, so a host
 * never shows a misleading partial plan; an empty list is no plan either. */
export function toPlanItems(
  values: unknown,
  toItem: (entry: Record<string, unknown>) => ToolPlanItem | undefined,
): ToolPlanItem[] | undefined {
  if (!Array.isArray(values)) return undefined;
  const items: ToolPlanItem[] = [];
  for (const value of values) {
    const item = isRecord(value) ? toItem(value) : undefined;
    if (!item) return undefined;
    items.push(item);
  }
  return items.length > 0 ? items : undefined;
}
