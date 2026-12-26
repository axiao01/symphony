<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from "vue";
import { fetchRuntimeState, triggerRefresh } from "./api";
import type { RuntimeStateSnapshot } from "./types";
import SummaryCards from "./components/SummaryCards.vue";
import RunningTable from "./components/RunningTable.vue";
import RetryTable from "./components/RetryTable.vue";
import IssueDetailDrawer from "./components/IssueDetailDrawer.vue";

const snapshot = ref<RuntimeStateSnapshot | null>(null);
const errorMessage = ref<string | null>(null);
const infoMessage = ref<string | null>(null);
const loading = ref(false);
const refreshing = ref(false);
const pollIntervalMs = ref(3000);
const nowMs = ref(Date.now());
const selectedIssue = ref<string | null>(null);

let pollHandle: ReturnType<typeof setInterval> | null = null;
let clockHandle: ReturnType<typeof setInterval> | null = null;

async function pollState(): Promise<void> {
  if (loading.value) return;
  loading.value = true;
  try {
    snapshot.value = await fetchRuntimeState();
    errorMessage.value = null;
  } catch (caught: unknown) {
    errorMessage.value =
      caught instanceof Error ? caught.message : "Unable to reach Symphony API";
  } finally {
    loading.value = false;
  }
}

async function handleRefreshNow(): Promise<void> {
  refreshing.value = true;
  infoMessage.value = null;
  try {
    const res = await triggerRefresh();
    infoMessage.value = res.coalesced
      ? "Refresh already queued — coalesced with active poll cycle."
      : "Immediate poll & reconciliation queued.";
    await pollState();
  } catch (caught: unknown) {
    errorMessage.value =
      caught instanceof Error ? caught.message : "Failed to trigger refresh";
  } finally {
    refreshing.value = false;
  }
}

function restartPolling(): void {
  if (pollHandle) {
    clearInterval(pollHandle);
    pollHandle = null;
  }
  if (pollIntervalMs.value > 0) {
    pollHandle = setInterval(() => {
      void pollState();
    }, pollIntervalMs.value);
  }
}

watch(pollIntervalMs, () => {
  restartPolling();
});

onMounted(() => {
  void pollState();
  restartPolling();
  clockHandle = setInterval(() => {
    nowMs.value = Date.now();
  }, 1000);
});

onUnmounted(() => {
  if (pollHandle) clearInterval(pollHandle);
  if (clockHandle) clearInterval(clockHandle);
});
</script>

<template>
  <main class="page">
    <header class="header">
      <div class="brand">
        <div class="brand-mark">S</div>
        <div>
          <h1>Symphony Observability</h1>
          <p class="brand-sub">
            Coding-agent orchestrator runtime ·
            <span v-if="snapshot" class="mono">
              updated {{ new Date(snapshot.generated_at).toLocaleTimeString() }}
            </span>
            <span v-else>connecting...</span>
          </p>
        </div>
      </div>

      <div class="header-controls">
        <span class="status-pill">
          <span
            class="status-dot"
            :class="{
              offline: Boolean(errorMessage),
              loading: !errorMessage && !snapshot,
            }"
          />
          <span v-if="errorMessage">Disconnected</span>
          <span v-else-if="snapshot">Live</span>
          <span v-else>Connecting</span>
        </span>

        <select
          v-model.number="pollIntervalMs"
          class="select"
          aria-label="Auto-refresh interval"
        >
          <option :value="2000">Poll: 2s</option>
          <option :value="3000">Poll: 3s</option>
          <option :value="5000">Poll: 5s</option>
          <option :value="10000">Poll: 10s</option>
          <option :value="0">Poll: Paused</option>
        </select>

        <button
          type="button"
          class="btn btn-primary"
          :disabled="refreshing"
          @click="handleRefreshNow"
        >
          {{ refreshing ? "Refreshing..." : "Refresh Now" }}
        </button>
      </div>
    </header>

    <div v-if="errorMessage" class="banner banner-error">
      <span>API Error: {{ errorMessage }}</span>
      <button type="button" class="btn" @click="pollState">Retry</button>
    </div>

    <div v-if="infoMessage" class="banner banner-info">
      <span>{{ infoMessage }}</span>
      <button type="button" class="btn" @click="infoMessage = null">Dismiss</button>
    </div>

    <SummaryCards :snapshot="snapshot" />

    <RunningTable
      :rows="snapshot?.running ?? []"
      :now-ms="nowMs"
      @select="selectedIssue = $event"
    />

    <RetryTable
      :rows="snapshot?.retrying ?? []"
      :now-ms="nowMs"
      @select="selectedIssue = $event"
    />

    <IssueDetailDrawer
      :issue-identifier="selectedIssue"
      @close="selectedIssue = null"
    />
  </main>
</template>
