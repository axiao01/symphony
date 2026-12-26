<script setup lang="ts">
import type { RetryQueueRow } from "../types";

defineProps<{
  rows: RetryQueueRow[];
  nowMs: number;
}>();

const emit = defineEmits<{
  select: [issueIdentifier: string];
}>();

function formatDueIn(dueAt: string, nowMs: number): string {
  const due = Date.parse(dueAt);
  if (Number.isNaN(due)) return dueAt;
  const diffSec = Math.ceil((due - nowMs) / 1000);
  if (diffSec <= 0) return "due now";
  if (diffSec < 60) return `in ${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  const rem = diffSec % 60;
  return `in ${mins}m ${rem}s`;
}
</script>

<template>
  <section class="section">
    <div class="section-header">
      <h2 class="section-title">
        Retry Queue
        <span class="count-badge">{{ rows.length }}</span>
      </h2>
    </div>

    <div v-if="rows.length === 0" class="empty-state">
      Retry queue is empty.
    </div>

    <div v-else class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Issue</th>
            <th>Attempt</th>
            <th>Due</th>
            <th>Scheduled Time</th>
            <th>Error / Reason</th>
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
              <span class="badge badge-retrying mono">#{{ row.attempt }}</span>
            </td>
            <td class="mono">{{ formatDueIn(row.due_at, nowMs) }}</td>
            <td class="mono" style="color: var(--text-muted)">
              {{ new Date(row.due_at).toLocaleTimeString() }}
            </td>
            <td class="truncate" :title="row.error ?? 'continuation check'">
              <span v-if="row.error" style="color: var(--red)">{{ row.error }}</span>
              <span v-else style="color: var(--text-muted)">continuation check</span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
