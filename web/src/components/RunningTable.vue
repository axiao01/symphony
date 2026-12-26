<script setup lang="ts">
import type { RunningSessionRow } from "../types";

defineProps<{
  rows: RunningSessionRow[];
  nowMs: number;
}>();

const emit = defineEmits<{
  select: [issueIdentifier: string];
}>();

function formatElapsed(startedAt: string, nowMs: number): string {
  const start = Date.parse(startedAt);
  if (Number.isNaN(start)) return "—";
  const sec = Math.max(0, Math.floor((nowMs - start) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m ${rem}s`;
}

function formatNum(n: number): string {
  return new Intl.NumberFormat().format(n);
}
</script>

<template>
  <section class="section">
    <div class="section-header">
      <h2 class="section-title">
        Running Sessions
        <span class="count-badge">{{ rows.length }}</span>
      </h2>
    </div>

    <div v-if="rows.length === 0" class="empty-state">
      No active coding-agent sessions running right now.
    </div>

    <div v-else class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Issue</th>
            <th>State</th>
            <th>Session ID</th>
            <th>Turns</th>
            <th>Last Event</th>
            <th>Message</th>
            <th>Tokens</th>
            <th>Elapsed</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="row.issue_id">
            <td>
              <button
                type="button"
                class="issue-link-btn"
                @click="emit('select', row.issue_identifier)"
              >
                {{ row.issue_identifier }}
              </button>
              <a
                v-if="row.issue_url"
                class="ext-link"
                :href="row.issue_url"
                target="_blank"
                rel="noopener noreferrer"
                title="Open in tracker"
              >
                ↗
              </a>
            </td>
            <td>
              <span class="badge badge-running">{{ row.state }}</span>
            </td>
            <td class="mono truncate" :title="row.session_id ?? ''">
              {{ row.session_id ?? "starting..." }}
            </td>
            <td class="mono">{{ row.turn_count }}</td>
            <td>
              <span class="badge badge-neutral mono">{{ row.last_event ?? "pending" }}</span>
            </td>
            <td class="truncate" :title="row.last_message">
              {{ row.last_message || "—" }}
            </td>
            <td class="mono">
              {{ formatNum(row.tokens.total_tokens) }}
            </td>
            <td class="mono">
              {{ formatElapsed(row.started_at, nowMs) }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
