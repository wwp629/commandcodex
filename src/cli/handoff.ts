import path from "node:path";
import { parseArgs } from "node:util";
import { HandoffStore } from "../store/handoff-store.js";
import type { AppConfig, HandoffRecord } from "../types.js";

export interface HandoffCliDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  timeoutMs?: number;
}

const DEFAULT_API_TIMEOUT_MS = 3_000;
const LOOPBACK_IPV4_OR_HOST_RE = /^(localhost|127\.0\.0\.1):(\d{1,5})$/i;
const LOOPBACK_IPV6_RE = /^\[::1\]:(\d{1,5})$/;

function sanitizeSecret(text: string, secret?: string): string {
  if (!secret) return text;
  return text.split(secret).join("[REDACTED]");
}

/** Validate ANTIGRAVITY_LS_ADDRESS as a strict loopback host:port (SSRF protection). */
export function parseLoopbackAddress(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\s/?#@]/.test(trimmed) || trimmed.includes("://")) {
    throw new Error("Invalid ANTIGRAVITY_LS_ADDRESS: expected loopback host:port");
  }
  const v6 = LOOPBACK_IPV6_RE.exec(trimmed);
  if (v6) {
    const port = Number(v6[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("Invalid ANTIGRAVITY_LS_ADDRESS port");
    }
    return `[::1]:${port}`;
  }
  const v4 = LOOPBACK_IPV4_OR_HOST_RE.exec(trimmed);
  if (v4) {
    const port = Number(v4[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("Invalid ANTIGRAVITY_LS_ADDRESS port");
    }
    return `${v4[1].toLowerCase()}:${port}`;
  }
  throw new Error("Rejected non-loopback ANTIGRAVITY_LS_ADDRESS");
}

function buildAdoptPrompt(record: HandoffRecord): string {
  const goal = record.packet.goal?.replace(/\s+/g, " ").trim().slice(0, 80);
  return [
    `请立即调用 worker_session(action="adopt", handoff_id="${record.handoff_id}", cwd="${record.cwd}") 接力上一会话的 Worker 与审查上下文。`,
    ...(goal ? [`当前目标：${goal}`] : []),
  ].join("\n");
}

function buildTitle(record: HandoffRecord, explicitTitle?: string, sourceTitle?: string): string {
  if (explicitTitle?.trim()) return explicitTitle.trim();
  const cleanSource = sourceTitle?.trim();
  if (cleanSource) {
    return cleanSource.endsWith("(续)") ? cleanSource : `${cleanSource} (续)`;
  }
  const goal = record.packet.goal?.replace(/\s+/g, " ").trim().slice(0, 40);
  return goal ? `${goal} (续)` : "CCX Handoff (续)";
}

interface GetConversationResponse {
  conversation?: {
    metadata?: {
      projectId?: string;
      environmentId?: string;
    };
    annotations?: {
      conversationGroupId?: string;
      title?: string;
    };
  };
  metadata?: {
    projectId?: string;
    environmentId?: string;
  };
  annotations?: {
    conversationGroupId?: string;
    title?: string;
  };
}

function resolveHandoffsDir(config: AppConfig): string {
  return config.handoffsDir ?? path.join(path.dirname(config.bindingsFile), "handoffs");
}

async function postConnectJson(
  fetchImpl: typeof fetch,
  url: string,
  csrfToken: string,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<Response> {
  return fetchImpl(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      "x-antigravity-csrf-token": csrfToken,
    },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/** Run `ccx handoff` CLI subcommands (`--open`, `--list`, `--show`, or positional equivalents). */
export async function runHandoffCli(
  config: AppConfig,
  args: string[],
  deps: HandoffCliDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const stdout = deps.stdout ?? ((text: string) => { process.stdout.write(text); });
  const stderr = deps.stderr ?? ((text: string) => { process.stderr.write(text); });
  const timeoutMs = deps.timeoutMs ?? DEFAULT_API_TIMEOUT_MS;
  const handoffStore = new HandoffStore(resolveHandoffsDir(config));

  const emitJson = (value: unknown) => {
    stdout(`${JSON.stringify(value, null, 2)}\n`);
  };

  let parsed: ReturnType<typeof parseArgs<{
    args: string[];
    allowPositionals: true;
    options: {
      open: { type: "string" };
      show: { type: "string" };
      list: { type: "boolean" };
      title: { type: "string" };
      model: { type: "string" };
    };
  }>>;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        open: { type: "string" },
        show: { type: "string" },
        list: { type: "boolean" },
        title: { type: "string" },
        model: { type: "string" },
      },
    });
  } catch (err) {
    stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  let mode: "open" | "show" | "list" | undefined;
  let handoffId: string | undefined;
  const pos = parsed.positionals;

  if (parsed.values.list || pos[0] === "list") {
    mode = "list";
  } else if (parsed.values.show) {
    mode = "show";
    handoffId = parsed.values.show;
  } else if (pos[0] === "show" && pos[1]) {
    mode = "show";
    handoffId = pos[1];
  } else if (parsed.values.open) {
    mode = "open";
    handoffId = parsed.values.open;
  } else if (pos[0] === "open" && pos[1]) {
    mode = "open";
    handoffId = pos[1];
  } else {
    stderr("Usage: ccx handoff --open <handoff_id> [--title <title>] [--model <model>] | --list | --show <handoff_id>\n");
    return 1;
  }

  if (mode === "list") {
    const pending = handoffStore.listPending();
    emitJson({
      ok: true,
      pending: pending.map((r) => ({
        handoff_id: r.handoff_id,
        from_conversation_id: r.from_conversation_id,
        target_conversation_id: r.target_conversation_id ?? null,
        cwd: r.cwd,
        worker: r.worker,
        session_id: r.session_id,
        review_session_id: r.review_session_id ?? null,
        goal: r.packet.goal ?? null,
        created_at: r.created_at,
        expires_at: r.expires_at,
      })),
    });
    return 0;
  }

  const record = handoffStore.get(handoffId!.trim());
  if (!record) {
    stderr(`Handoff "${handoffId}" not found\n`);
    return 1;
  }

  if (mode === "show") {
    emitJson({ ok: true, handoff: record });
    return 0;
  }

  if (record.adopted_at !== undefined) {
    stderr(`Handoff "${record.handoff_id}" was already adopted by "${record.adopted_by}"\n`);
    return 1;
  }
  if (Date.parse(record.expires_at) <= Date.now()) {
    stderr(`Handoff "${record.handoff_id}" has expired\n`);
    return 1;
  }
  if (record.target_conversation_id) {
    stderr(`Handoff "${record.handoff_id}" is already reserved for conversation "${record.target_conversation_id}"\n`);
    return 1;
  }

  const rawAddress = env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  const adoptPrompt = buildAdoptPrompt(record);
  const manualFallback = (reason: string, apiStatus: number | null = null) => {
    emitJson({
      ok: true,
      mode: "manual_fallback",
      reason: sanitizeSecret(reason, csrfToken),
      api_status: apiStatus,
      handoff_id: record.handoff_id,
      cwd: record.cwd,
      adopt_prompt: adoptPrompt,
      next_step: `Open a new conversation in "${record.cwd}" and send the adopt_prompt above.`,
    });
    return 0;
  };

  let address: string | undefined;
  if (rawAddress) {
    try {
      address = parseLoopbackAddress(rawAddress);
    } catch (err) {
      stderr(`${sanitizeSecret(err instanceof Error ? err.message : String(err), csrfToken)}\n`);
      return 1;
    }
  }

  if (!address || !csrfToken) {
    return manualFallback("missing_api_env", null);
  }

  const baseUrl = `http://${address}`;
  const srcConversationId = env.ANTIGRAVITY_CONVERSATION_ID?.trim();
  let srcProjectId: string | undefined;
  let srcEnvironmentId: string | undefined;
  let srcGroupId: string | undefined;
  let srcTitle: string | undefined;

  if (srcConversationId) {
    try {
      const getResp = await postConnectJson(
        fetchImpl,
        `${baseUrl}/product.v1.ConversationService/GetConversation`,
        csrfToken,
        { conversationId: srcConversationId },
        timeoutMs,
      );
      if (getResp.status === 404 || getResp.status === 403) {
        return manualFallback(`get_conversation_http_${getResp.status}`, getResp.status);
      }
      if (!getResp.ok) {
        return manualFallback(`get_conversation_http_${getResp.status}`, getResp.status);
      }
      const data = (await getResp.json()) as GetConversationResponse;
      const meta = data.conversation?.metadata ?? data.metadata;
      const annotations = data.conversation?.annotations ?? data.annotations;
      srcProjectId = meta?.projectId?.trim() || undefined;
      srcEnvironmentId = meta?.environmentId?.trim() || undefined;
      srcGroupId = annotations?.conversationGroupId?.trim() || undefined;
      srcTitle = annotations?.title?.trim() || undefined;
    } catch (err) {
      return manualFallback(
        `get_conversation_error: ${err instanceof Error ? err.message : String(err)}`,
        null,
      );
    }
  }

  const projectId = srcProjectId || env.ANTIGRAVITY_PROJECT_ID?.trim() || undefined;
  const title = buildTitle(record, parsed.values.title, srcTitle);
  const createBody: Record<string, unknown> = {
    title,
    prompt: [{ text: adoptPrompt }],
    ...(projectId ? { projectId } : {}),
    ...(projectId && srcEnvironmentId ? { environmentId: srcEnvironmentId } : {}),
    ...(parsed.values.model?.trim() ? { model: parsed.values.model.trim() } : {}),
  };

  let newConversationId: string | undefined;
  try {
    const createResp = await postConnectJson(
      fetchImpl,
      `${baseUrl}/product.v1.ConversationService/CreateConversation`,
      csrfToken,
      createBody,
      timeoutMs,
    );
    if (!createResp.ok) {
      return manualFallback(`create_conversation_http_${createResp.status}`, createResp.status);
    }
    const created = (await createResp.json()) as { conversation?: { id?: string }; id?: string };
    newConversationId = created.conversation?.id?.trim() || created.id?.trim() || undefined;
    if (!newConversationId) {
      return manualFallback("create_conversation_missing_id", createResp.status);
    }
  } catch (err) {
    return manualFallback(
      `create_conversation_error: ${err instanceof Error ? err.message : String(err)}`,
      null,
    );
  }

  try {
    handoffStore.setTargetConversation(record.handoff_id, newConversationId);
  } catch (err) {
    emitJson({
      ok: false,
      mode: "api_conflict",
      handoff_id: record.handoff_id,
      new_conversation_id: newConversationId,
      error: sanitizeSecret(err instanceof Error ? err.message : String(err), csrfToken),
    });
    return 1;
  }

  let grouped = false;
  let conversationGroupId: string | undefined;
  if (srcConversationId) {
    conversationGroupId = srcGroupId || `ccx-handoff-${record.handoff_id}`;
    try {
      const [srcRes, dstRes] = await Promise.all([
        postConnectJson(
          fetchImpl,
          `${baseUrl}/product.v1.ConversationService/UpdateConversation`,
          csrfToken,
          { conversationId: srcConversationId, annotations: { conversationGroupId } },
          timeoutMs,
        ),
        postConnectJson(
          fetchImpl,
          `${baseUrl}/product.v1.ConversationService/UpdateConversation`,
          csrfToken,
          { conversationId: newConversationId, annotations: { conversationGroupId } },
          timeoutMs,
        ),
      ]);
      grouped = srcRes.ok && dstRes.ok;
    } catch {
      grouped = false;
    }
  }

  emitJson({
    ok: true,
    mode: "api",
    handoff_id: record.handoff_id,
    new_conversation_id: newConversationId,
    title,
    grouped,
    ...(grouped && conversationGroupId ? { conversation_group_id: conversationGroupId } : {}),
  });
  return 0;
}
