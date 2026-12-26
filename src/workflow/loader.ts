import * as fs from "node:fs/promises";
import * as path from "node:path";
import YAML from "yaml";
import { err, ok, type Result, type WorkflowDefinition } from "../domain/types.js";
import { WorkflowError } from "../domain/errors.js";

export function resolveWorkflowPath(explicitPath?: string, cwd: string = process.cwd()): string {
  if (explicitPath !== undefined && explicitPath.trim().length > 0) {
    return path.resolve(cwd, explicitPath);
  }
  return path.resolve(cwd, "WORKFLOW.md");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse WORKFLOW.md content into YAML front matter map + trimmed prompt body (SPEC Section 5.2).
 */
export function parseWorkflowContent(
  content: string,
  workflowPath: string,
): Result<WorkflowDefinition, WorkflowError> {
  // Normalize BOM if present
  const normalized = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const lines = normalized.split(/\r?\n/);

  if (lines[0]?.trimEnd() !== "---") {
    return ok({
      path: workflowPath,
      config: {},
      prompt_template: normalized.trim(),
    });
  }

  let closingIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]?.trimEnd() === "---") {
      closingIndex = i;
      break;
    }
  }

  if (closingIndex === -1) {
    return err(
      new WorkflowError(
        "workflow_parse_error",
        `Unterminated YAML front matter in ${workflowPath}: missing closing '---'`,
      ),
    );
  }

  const frontMatterText = lines.slice(1, closingIndex).join("\n");
  const promptBody = lines.slice(closingIndex + 1).join("\n").trim();

  if (frontMatterText.trim().length === 0) {
    return ok({
      path: workflowPath,
      config: {},
      prompt_template: promptBody,
    });
  }

  let parsed: unknown;
  try {
    parsed = YAML.parse(frontMatterText);
  } catch (caught: unknown) {
    const message = caught instanceof Error ? caught.message : String(caught);
    return err(
      new WorkflowError(
        "workflow_parse_error",
        `Failed to parse YAML front matter in ${workflowPath}: ${message}`,
        { cause: caught },
      ),
    );
  }

  if (parsed === null || parsed === undefined) {
    return ok({
      path: workflowPath,
      config: {},
      prompt_template: promptBody,
    });
  }

  if (!isPlainObject(parsed)) {
    return err(
      new WorkflowError(
        "workflow_front_matter_not_a_map",
        `YAML front matter in ${workflowPath} must decode to a mapping/object`,
      ),
    );
  }

  return ok({
    path: workflowPath,
    config: parsed,
    prompt_template: promptBody,
  });
}

export async function loadWorkflowFile(
  explicitPath?: string,
  cwd: string = process.cwd(),
): Promise<Result<WorkflowDefinition, WorkflowError>> {
  const workflowPath = resolveWorkflowPath(explicitPath, cwd);
  let raw: string;
  try {
    raw = await fs.readFile(workflowPath, "utf8");
  } catch (caught: unknown) {
    const message = caught instanceof Error ? caught.message : String(caught);
    return err(
      new WorkflowError(
        "missing_workflow_file",
        `Unable to read workflow file at ${workflowPath}: ${message}`,
        { cause: caught, details: { path: workflowPath } },
      ),
    );
  }

  return parseWorkflowContent(raw, workflowPath);
}
