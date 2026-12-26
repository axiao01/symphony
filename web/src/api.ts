import type {
  IssueDetailSnapshot,
  RefreshResponse,
  RuntimeStateSnapshot,
} from "./types";

interface ApiErrorBody {
  error?: {
    code?: string;
    message?: string;
  };
}

async function parseJsonOrThrow<T>(response: Response): Promise<T> {
  const text = await response.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`Invalid JSON response (HTTP ${response.status})`);
    }
  }

  if (!response.ok) {
    const errBody = parsed as ApiErrorBody | null;
    const message = errBody?.error?.message ?? `Request failed with HTTP ${response.status}`;
    throw new Error(message);
  }

  return parsed as T;
}

export async function fetchRuntimeState(): Promise<RuntimeStateSnapshot> {
  const res = await fetch("/api/v1/state", {
    headers: { accept: "application/json" },
    cache: "no-store",
  });
  return parseJsonOrThrow<RuntimeStateSnapshot>(res);
}

export async function fetchIssueDetail(issueIdentifier: string): Promise<IssueDetailSnapshot> {
  const res = await fetch(`/api/v1/${encodeURIComponent(issueIdentifier)}`, {
    headers: { accept: "application/json" },
    cache: "no-store",
  });
  return parseJsonOrThrow<IssueDetailSnapshot>(res);
}

export async function triggerRefresh(): Promise<RefreshResponse> {
  const res = await fetch("/api/v1/refresh", {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
    },
    body: "{}",
  });
  return parseJsonOrThrow<RefreshResponse>(res);
}
