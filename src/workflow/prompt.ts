import { Liquid, ParseError, type Template } from "liquidjs";
import { err, ok, type Issue, type Result } from "../domain/types.js";
import { WorkflowError } from "../domain/errors.js";

export const DEFAULT_FALLBACK_PROMPT =
  "You are working on an issue from the configured tracker.";

const liquidEngine = new Liquid({
  strictVariables: true,
  strictFilters: true,
  ownPropertyOnly: true,
});

function serializeIssueForTemplate(issue: Issue): Record<string, unknown> {
  return {
    id: issue.id,
    native_ref: issue.native_ref,
    identifier: issue.identifier,
    title: issue.title,
    description: issue.description,
    priority: issue.priority,
    state: issue.state,
    branch_name: issue.branch_name,
    url: issue.url,
    assignee_id: issue.assignee_id,
    labels: [...issue.labels],
    blocked_by: issue.blocked_by.map((b) => ({
      id: b.id,
      identifier: b.identifier,
      state: b.state,
    })),
    dispatchable: issue.dispatchable,
    created_at: issue.created_at,
    updated_at: issue.updated_at,
  };
}

/**
 * Render the workflow prompt template strictly with `issue` and `attempt` (SPEC Section 5.4 & 12).
 */
export async function renderPromptTemplate(options: {
  readonly template: string;
  readonly issue: Issue;
  readonly attempt: number | null;
}): Promise<Result<string, WorkflowError>> {
  const trimmed = options.template.trim();
  if (trimmed.length === 0) {
    return ok(DEFAULT_FALLBACK_PROMPT);
  }

  let parsed: Template[];
  try {
    parsed = liquidEngine.parse(trimmed);
  } catch (caught: unknown) {
    const message = caught instanceof Error ? caught.message : String(caught);
    // SPEC Section 5.5 classifies unknown filters as template_render_error.
    const isUnknownFilter = /undefined filter/i.test(message);
    return err(
      new WorkflowError(
        isUnknownFilter ? "template_render_error" : "template_parse_error",
        isUnknownFilter
          ? `Prompt template render error: ${message}`
          : `Prompt template parse error: ${message}`,
        { cause: caught },
      ),
    );
  }

  try {
    const rendered = await liquidEngine.render(parsed, {
      issue: serializeIssueForTemplate(options.issue),
      attempt: options.attempt,
    });
    return ok(rendered);
  } catch (caught: unknown) {
    const message = caught instanceof Error ? caught.message : String(caught);
    const code = caught instanceof ParseError ? "template_parse_error" : "template_render_error";
    return err(
      new WorkflowError(code, `Prompt template render error: ${message}`, {
        cause: caught,
      }),
    );
  }
}

/**
 * Continuation guidance for turn 2..max_turns on an existing thread (SPEC Section 7.1 & 10.2).
 */
export function buildContinuationPrompt(options: {
  readonly issue: Issue;
  readonly turnNumber: number;
  readonly maxTurns: number;
}): string {
  return [
    `Continuation guidance (turn ${options.turnNumber} of ${options.maxTurns}):`,
    `Issue ${options.issue.identifier} ("${options.issue.title}") is still in active state "${options.issue.state}".`,
    "Continue from the prior thread history in this workspace without repeating completed work.",
    "Verify remaining requirements, run tests/checks, and move the issue to the workflow's handoff or terminal state when ready.",
  ].join("\n");
}
