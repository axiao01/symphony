<script setup lang="ts">
import { ref, watch } from "vue";
import { fetchIssueDetail } from "../api";
import type { IssueDetailSnapshot } from "../types";

const props = defineProps<{
  issueIdentifier: string | null;
}>();

const emit = defineEmits<{
  close: [];
}>();

const detail = ref<IssueDetailSnapshot | null>(null);
const loading = ref(false);
const error = ref<string | null>(null);
const showRawJson = ref(false);

async function loadDetail(identifier: string): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    detail.value = await fetchIssueDetail(identifier);
  } catch (caught: unknown) {
    error.value = caught instanceof Error ? caught.message : String(caught);
    detail.value = null;
  } finally {
    loading.value = false;
  }
}

watch(
  () => props.issueIdentifier,
  (id) => {
    showRawJson.value = false;
    if (id) {
      void loadDetail(id);
    } else {
      detail.value = null;
      error.value = null;
    }
  },
  { immediate: true },
);
</script>

<template>
  <div v-if="issueIdentifier" class="drawer-backdrop" @click.self="emit('close')">
    <aside class="drawer" role="dialog" aria-label="Issue runtime details">
      <div class="drawer-header">
        <div>
          <span class="mono" style="font-size: 16px; font-weight: 650">
            {{ issueIdentifier }}
          </span>
          <span
            v-if="detail"
            class="badge"
            :class="{
              'badge-running': detail.status === 'running',
              'badge-retrying': detail.status === 'retrying',
              'badge-neutral': detail.status === 'completed' || detail.status === 'released',
            }"
            style="margin-left: 10px"
          >
            {{ detail.status }}
          </span>
        </div>
        <div style="display: flex; gap: 8px">
          <button
            type="button"
            class="btn"
            :disabled="loading"
            @click="issueIdentifier && loadDetail(issueIdentifier)"
          >
            Reload
          </button>
          <button type="button" class="btn" @click="emit('close')">Close</button>
        </div>
      </div>

      <div class="drawer-body">
        <div v-if="loading && !detail" class="empty-state">Loading issue details...</div>

        <div v-else-if="error" class="banner banner-error">
          <span>{{ error }}</span>
        </div>

        <template v-else-if="detail">
          <div class="kv-grid">
            <div class="kv-key">Issue ID</div>
            <div class="kv-val mono">{{ detail.issue_id }}</div>

            <div class="kv-key">Workspace</div>
            <div class="kv-val mono">{{ detail.workspace.path || "—" }}</div>

            <div class="kv-key">Restarts</div>
            <div class="kv-val mono">{{ detail.attempts.restart_count }}</div>

            <div class="kv-key">Retry Attempt</div>
            <div class="kv-val mono">
              {{ detail.attempts.current_retry_attempt ?? "none" }}
            </div>

            <template v-if="detail.issue_url">
              <div class="kv-key">Tracker URL</div>
              <div class="kv-val">
                <a :href="detail.issue_url" target="_blank" rel="noopener noreferrer">
                  {{ detail.issue_url }}
                </a>
              </div>
            </template>
          </div>

          <div v-if="detail.last_error" class="banner banner-error" style="margin-bottom: 0">
            <span>Last error: {{ detail.last_error }}</span>
          </div>

          <div v-if="detail.running">
            <h3 style="margin: 0 0 8px; font-size: 13px; color: var(--text-muted)">
              Active Session
            </h3>
            <div class="kv-grid">
              <div class="kv-key">Session ID</div>
              <div class="kv-val mono">{{ detail.running.session_id ?? "starting..." }}</div>
              <div class="kv-key">State</div>
              <div class="kv-val">{{ detail.running.state }}</div>
              <div class="kv-key">Turn Count</div>
              <div class="kv-val mono">{{ detail.running.turn_count }}</div>
              <div class="kv-key">Tokens</div>
              <div class="kv-val mono">
                total {{ detail.running.tokens.total_tokens }} (in
                {{ detail.running.tokens.input_tokens }} / out
                {{ detail.running.tokens.output_tokens }})
              </div>
              <div class="kv-key">Last Event</div>
              <div class="kv-val mono">{{ detail.running.last_event ?? "—" }}</div>
            </div>
          </div>

          <div v-if="detail.retry">
            <h3 style="margin: 0 0 8px; font-size: 13px; color: var(--text-muted)">
              Scheduled Retry
            </h3>
            <div class="kv-grid">
              <div class="kv-key">Attempt</div>
              <div class="kv-val mono">#{{ detail.retry.attempt }}</div>
              <div class="kv-key">Due At</div>
              <div class="kv-val mono">{{ detail.retry.due_at }}</div>
              <div class="kv-key">Reason</div>
              <div class="kv-val">{{ detail.retry.error ?? "continuation check" }}</div>
            </div>
          </div>

          <div>
            <h3 style="margin: 0 0 8px; font-size: 13px; color: var(--text-muted)">
              Recent Events ({{ detail.recent_events.length }})
            </h3>
            <div v-if="detail.recent_events.length === 0" style="color: var(--text-dim)">
              No events recorded yet.
            </div>
            <div v-else class="event-list">
              <div
                v-for="(ev, idx) in [...detail.recent_events].reverse()"
                :key="`${ev.at}-${idx}`"
                class="event-item"
              >
                <div class="event-item-top">
                  <span class="mono" style="color: var(--accent)">{{ ev.event }}</span>
                  <span class="mono" style="color: var(--text-dim)">
                    {{ new Date(ev.at).toLocaleTimeString() }}
                  </span>
                </div>
                <div>{{ ev.message }}</div>
              </div>
            </div>
          </div>

          <div>
            <button type="button" class="btn" @click="showRawJson = !showRawJson">
              {{ showRawJson ? "Hide Raw JSON" : "Show Raw JSON" }}
            </button>
            <pre v-if="showRawJson" class="code-block" style="margin-top: 10px">{{
              JSON.stringify(detail, null, 2)
            }}</pre>
          </div>
        </template>
      </div>
    </aside>
  </div>
</template>
