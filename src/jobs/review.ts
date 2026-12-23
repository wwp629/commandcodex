import { z } from "zod";
import type { ContextPacket, ReviewFinding, ReviewResult, ReviewScope, TurnContract } from "../types.js";
import { clipLabel } from "./projection.js";

const reviewSchema = z.object({
  verdict: z.enum(["APPROVE", "REQUEST_CHANGES", "INCOMPLETE"]),
  summary: z.string().optional(),
  findings: z.array(z.object({
    severity: z.enum(["critical", "high", "medium", "low", "info"]),
    file: z.string().optional(),
    line: z.number().int().positive().optional(),
    issue: z.string().trim().min(1),
    suggestion: z.string().optional(),
    in_scope: z.boolean().optional(),
  })),
});

export function countBlockingFindings(findings: ReviewFinding[]): number {
  return findings.filter((finding) =>
    finding.in_scope !== false && (finding.severity === "critical" || finding.severity === "high"),
  ).length;
}

export function formatReviewFollowup(jobId: string, result: ReviewResult | undefined, scope?: ReviewScope): string {
  const parsed = reviewSchema.safeParse(result);
  if (!parsed.success || result?.parse_error) throw new Error("previous_review_job requires structured review findings");
  const { verdict, findings } = parsed.data;
  const blocking = findings.filter((item) => item.in_scope !== false && (item.severity === "critical" || item.severity === "high"));
  const prioritized = blocking.length ? [...blocking, ...findings.filter((item) => !blocking.includes(item))] : findings;
  const items = prioritized.slice(0, 12).map((item, index) => {
    const location = item.file ? ` ${clipLabel(item.file, 140)}${item.line ? ":" + item.line : ""}` : "";
    return `F${index + 1}. [${item.severity}]${location} ${clipLabel(item.issue, 220)}`;
  });
  return [
    `[Previous review ${jobId}: ${verdict}, ${findings.length} findings, ${blocking.length} blocking]`,
    `Prior scope: base=${scope?.merge_base_sha ?? scope?.base_sha ?? "working tree"}, HEAD=${scope?.head_sha ?? "unknown"}.`,
    ...items,
    findings.length > items.length && `Showing ${items.length} of ${findings.length}. Check remaining issues in the full diff.`,
    "Checklist verification ONLY: verify whether the prior blocking findings above are resolved in the current pinned scope and whether the fix hunk itself introduced a direct regression. Do NOT expand scope or add new nitpicks on unchanged code. Return APPROVE once blocking items are resolved.",
  ].filter(Boolean).join("\n");
}

/** A malformed or absent verdict never becomes an approval. */
export function parseReviewResult(fullMessage: string): ReviewResult {
  try {
    const lines = fullMessage.split(/\r?\n/);
    const last = lines.findLastIndex((line) => Boolean(line.trim()));
    let fence: { marker: string; start: number; json: boolean } | undefined;
    let json = fullMessage.trim();
    for (let index = 0; index <= last; index++) {
      const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[index]);
      if (!match) continue;
      const [, marker, info] = match;
      if (fence) {
        if (marker[0] !== fence.marker[0] || marker.length < fence.marker.length || info.trim()) continue;
        if (fence.json && index === last) json = lines.slice(fence.start, index).join("\n");
        fence = undefined;
      } else if (marker[0] !== "`" || !info.includes("`")) {
        fence = { marker, start: index + 1, json: info.trim().toLowerCase() === "json" };
      }
    }
    if (fence) throw new Error("Unterminated Markdown fence in review response");
    if (!json) throw new Error("Missing review verdict JSON");
    return reviewSchema.parse(JSON.parse(json));
  } catch (err) {
    return { verdict: "INCOMPLETE", findings: [],
      parse_error: `Invalid review result: ${err instanceof Error ? err.message : String(err)}`.slice(0, 1000) };
  }
}

export function formatContextPacket(packet: ContextPacket, maxChars = 32000): string {
  const title = "[Context handoff]";
  const list = (items?: string[]) => items?.map((item) => `- ${item}`) ?? [];
  const sections = [
    { heading: "", items: packet.goal ? [`Goal: ${packet.goal}`] : [], required: false },
    { heading: "Decisions:", items: list(packet.decisions), required: false },
    { heading: "Constraints:", items: list(packet.constraints), required: true },
    { heading: "Files:", items: list(packet.files), required: false },
    { heading: "Verify commands:", items: list(packet.verify_commands), required: true },
  ];
  const text = [title, ...sections.flatMap(({ heading, items }) =>
    heading && items.length ? [heading, ...items] : items)].join("\n");
  const budget = Math.max(0, Math.floor(maxChars));
  if (text.length <= budget) return text;
  if (budget <= title.length) return title.slice(0, budget);

  const lines = [title];
  let remaining = budget - title.length;
  const append = ({ heading, items }: (typeof sections)[number]) => {
    let complete = true;
    for (const item of items) {
      const length = item.length + 1 + (heading ? heading.length + 1 : 0);
      if (length > remaining) {
        complete = false;
        continue;
      }
      if (heading) {
        lines.push(heading);
        heading = "";
      }
      lines.push(item);
      remaining -= length;
    }
    return complete;
  };
  const keptRequired = sections.filter((section) => section.required).map(append).every(Boolean);
  const marker = "\n...(context handoff truncated)";
  const notice = remaining >= marker.length ? marker : "";
  remaining -= notice.length;
  if (keptRequired) sections.filter((section) => !section.required).forEach(append);
  return lines.join("\n") + notice;
}

export function formatTurnContract(contract: TurnContract, maxChars?: number): string | undefined {
  const criteria = contract.acceptance_criteria?.map((s) => s.trim()).filter(Boolean) ?? [];
  const commands = contract.verify_commands?.filter((s) => s.trim().length > 0) ?? [];
  const onFailure = contract.on_failure;
  if (!criteria.length && !commands.length && !onFailure) return undefined;

  const lines = ["[Turn contract]"];
  if (criteria.length) {
    lines.push("Acceptance criteria (verify each):", ...criteria.map((c) => `- ${c}`));
  }
  if (commands.length) {
    lines.push("Run directly (no trailing | tail or | grep pipes) and report exact pass/fail output:", ...commands.map((c) => `- ${c}`));
  }
  if (onFailure === "diagnose_and_fix") {
    lines.push("On failure: diagnose_and_fix — test the cause with quantitative evidence and fix within allowed_paths (up to 3 focused attempts).");
  } else if (onFailure === "report") {
    lines.push("On failure: report — stop speculative edits. Give the root cause, evidence and recommended fix.");
  }
  lines.push("Finish without stopping halfway. Pass/fail first, evidence and blockers, no bureaucratic hedging.");
  const text = lines.join("\n");
  if (maxChars === undefined) return text;
  const budget = Math.max(0, Math.floor(maxChars));
  if (text.length <= budget) return text;
  const marker = "\n...(turn contract truncated)";
  return budget <= marker.length ? text.slice(0, budget) : text.slice(0, budget - marker.length) + marker;
}
