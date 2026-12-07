import { languageFromExtension } from "./languageDetect";

/**
 * Step-template JSON files embed scripts as JSON-escaped strings inside
 * properties under the top-level `Properties` object. Diffing the raw JSON
 * is unreadable — the entire script change shows up as one giant `-` line
 * and one giant `+` line. `extractScripts` reads the parsed before/after
 * step templates and pulls out every embedded script so each one can be
 * shown in its own syntax-highlighted side-by-side diff.
 *
 * Handles:
 *   - `Octopus.Action.Script.ScriptBody`              (the inline script)
 *   - `Octopus.Action.Terraform.Template`             (HCL)
 *   - `Octopus.Action.Terraform.VariableValues`       (HCL)
 *   - `Octopus.Action.CustomScripts.{phase}.{ext}`    (pre/deploy/post custom scripts)
 *
 * This is a refactor of the Hyponome PullRequest.cshtml logic to work on
 * parsed JSON instead of patch text, which is dramatically simpler and
 * also lets us surface multiple scripts from one file at once.
 */

const SCRIPT_BODY_KEY = "Octopus.Action.Script.ScriptBody";
const SCRIPT_SYNTAX_KEY = "Octopus.Action.Script.Syntax";
const TERRAFORM_TEMPLATE_KEY = "Octopus.Action.Terraform.Template";
const TERRAFORM_VARS_KEY = "Octopus.Action.Terraform.VariableValues";
const CUSTOM_SCRIPTS_PREFIX = "Octopus.Action.CustomScripts.";

export interface ExtractedScript {
  /** Unique key for React (the Octopus property name). */
  key: string;
  /** Human-readable tab label. */
  label: string;
  /** Original script content, or null if newly added. */
  before: string | null;
  /** New script content, or null if removed. */
  after: string | null;
  /** Monaco language id. */
  language: string;
}

interface StepTemplate {
  Properties?: Record<string, unknown>;
}

export interface ExtractionResult {
  scripts: ExtractedScript[];
  /** JSON syntax error in the base ("before") version, if any. */
  beforeError: string | null;
  /** JSON syntax error in the head ("after") version, if any. */
  afterError: string | null;
}

export function extractScripts(
  beforeJson: string | null,
  afterJson: string | null,
): ExtractionResult {
  const beforeResult = parseJson<StepTemplate>(beforeJson);
  const afterResult = parseJson<StepTemplate>(afterJson);
  return {
    scripts: collectScripts(beforeResult.value, afterResult.value),
    beforeError: beforeResult.error,
    afterError: afterResult.error,
  };
}

function collectScripts(
  before: StepTemplate | null,
  after: StepTemplate | null,
): ExtractedScript[] {
  if (!before?.Properties && !after?.Properties) return [];

  const results: ExtractedScript[] = [];

  pushIfPresent(results, before, after, SCRIPT_BODY_KEY, "Script", () =>
    detectMainScriptLanguage(before, after),
  );
  pushIfPresent(results, before, after, TERRAFORM_TEMPLATE_KEY, "Terraform template", () => "hcl");
  pushIfPresent(results, before, after, TERRAFORM_VARS_KEY, "Terraform variables", () => "hcl");

  // Custom scripts are keyed by phase + extension, e.g.
  //   Octopus.Action.CustomScripts.PreDeploy.ps1
  //   Octopus.Action.CustomScripts.Deploy.sh
  //   Octopus.Action.CustomScripts.PostDeploy.csx
  const customKeys = new Set<string>();
  for (const obj of [before, after]) {
    if (!obj?.Properties) continue;
    for (const key of Object.keys(obj.Properties)) {
      if (key.startsWith(CUSTOM_SCRIPTS_PREFIX)) customKeys.add(key);
    }
  }
  for (const key of [...customKeys].sort()) {
    const suffix = key.slice(CUSTOM_SCRIPTS_PREFIX.length); // e.g. "PreDeploy.ps1"
    const ext = suffix.split(".").pop() ?? "";
    pushIfPresent(results, before, after, key, `Custom: ${suffix}`, () =>
      languageFromExtension(ext),
    );
  }

  return results;
}

function pushIfPresent(
  out: ExtractedScript[],
  before: StepTemplate | null,
  after: StepTemplate | null,
  key: string,
  label: string,
  language: () => string,
): void {
  const beforeVal = readString(before?.Properties?.[key]);
  const afterVal = readString(after?.Properties?.[key]);
  if (beforeVal === null && afterVal === null) return;
  // Don't surface a tab for a script that exists but didn't change in this PR.
  if (beforeVal !== null && afterVal !== null && beforeVal === afterVal) return;
  out.push({ key, label, before: beforeVal, after: afterVal, language: language() });
}

function readString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function parseJson<T>(text: string | null): { value: T | null; error: string | null } {
  if (!text) return { value: null, error: null };
  try {
    return { value: JSON.parse(text) as T, error: null };
  } catch (err) {
    return { value: null, error: describeJsonError(err, text) };
  }
}

/**
 * Turns a JSON.parse error into a message that points at the mistake.
 *
 * Browsers word these errors differently: Chrome reports
 * "... at position N (line L column C)", Firefox "... at line L column C",
 * Safari often gives no location at all.
 *
 * The parser reports where it gave up, which isn't always where the mistake
 * is. A missing comma is reported at the start of the *next* property, often
 * on the following line. In that case, point at the end of the previous
 * value, which is where the comma belongs.
 */
function describeJsonError(err: unknown, text: string): string {
  const message = err instanceof Error ? err.message : String(err);
  const position = errorPosition(message, text);
  if (position === null) return message;

  // Strip any location the browser already added, so it isn't shown twice.
  const reason = message
    .replace(/^JSON\.parse:\s*/i, "")
    .replace(/\s+(in JSON\s+)?at position \d+.*$/i, "")
    .replace(/\s+(in \w+\s+)?at line \d+ column \d+.*$/i, "");

  if (/expected ',' or/i.test(message)) {
    let end = position;
    while (end > 0 && /\s/.test(text[end - 1])) end--;
    const at = lineAndColumn(text, end);
    const where = text.slice(end, position).includes("\n")
      ? `at the end of line ${at.line}`
      : `at line ${at.line} column ${at.column}`;
    return `${reason}. Is a ',' missing ${where}?`;
  }

  const at = lineAndColumn(text, position);
  return `${reason} (line ${at.line} column ${at.column})`;
}

/** The 0-based character offset the browser reported, if it reported one. */
function errorPosition(message: string, text: string): number | null {
  const pos = /position (\d+)/i.exec(message);
  if (pos) return Number(pos[1]);
  const lc = /line (\d+) column (\d+)/i.exec(message);
  if (!lc) return null;
  const lines = text.split("\n");
  const line = Number(lc[1]);
  if (line < 1 || line > lines.length) return null;
  let offset = 0;
  for (let i = 0; i < line - 1; i++) offset += lines[i].length + 1;
  return offset + Number(lc[2]) - 1;
}

/** 1-based line and column of a 0-based character offset. */
function lineAndColumn(text: string, position: number): { line: number; column: number } {
  const preceding = text.slice(0, position).split("\n");
  return { line: preceding.length, column: preceding[preceding.length - 1].length + 1 };
}

function detectMainScriptLanguage(
  before: StepTemplate | null,
  after: StepTemplate | null,
): string {
  // Prefer the NEW syntax declaration if present (handles PRs that change syntax).
  const syntax =
    readString(after?.Properties?.[SCRIPT_SYNTAX_KEY]) ??
    readString(before?.Properties?.[SCRIPT_SYNTAX_KEY]) ??
    "PowerShell";
  switch (syntax.toLowerCase()) {
    case "bash":
    case "sh":
      return "shell";
    case "powershell":
      return "powershell";
    case "python":
      return "python";
    case "csharp":
      return "csharp";
    case "fsharp":
      return "fsharp";
    case "terraform":
      return "hcl";
    default:
      return syntax.toLowerCase();
  }
}
