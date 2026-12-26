<script setup lang="ts">
import { computed } from "vue";
import type { RuntimeStateSnapshot } from "../types";

const props = defineProps<{
  snapshot: RuntimeStateSnapshot | null;
}>();

function formatNumber(n: number): string {
  return new Intl.NumberFormat().format(n);
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0s";
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const remSec = Math.round(seconds % 60);
  if (mins < 60) return `${mins}m ${remSec}s`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${remMins}m`;
}

const rateLimitSummary = computed(() => {
  const rl = props.snapshot?.rate_limits;
  if (!rl) return { label: "None reported", detail: "Waiting for agent telemetry" };
  const entries = Object.entries(rl)
    .slice(0, 3)
    .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`);
  return {
    label: "Active",
    detail: entries.join(" · ") || "Snapshot available",
  };
});
</script>

<template>
  <section class="cards">
    <div class="card">
      <div class="card-label">Running Sessions</div>
      <div class="card-value" style="color: var(--green)">
        {{ snapshot ? snapshot.counts.running : "—" }}
      </div>
      <div class="card-meta">Active coding-agent workers</div>
    </div>

    <div class="card">
      <div class="card-label">Retry Queue</div>
      <div class="card-value" style="color: var(--amber)">
        {{ snapshot ? snapshot.counts.retrying : "—" }}
      </div>
      <div class="card-meta">Continuation &amp; backoff scheduled</div>
    </div>

    <div class="card">
      <div class="card-label">Total Tokens</div>
      <div class="card-value mono">
        {{ snapshot ? formatNumber(snapshot.codex_totals.total_tokens) : "—" }}
      </div>
      <div class="card-meta mono" v-if="snapshot">
        in {{ formatNumber(snapshot.codex_totals.input_tokens) }} / out
        {{ formatNumber(snapshot.codex_totals.output_tokens) }}
      </div>
      <div class="card-meta" v-else>Aggregate session tokens</div>
    </div>

    <div class="card">
      <div class="card-label">Active Runtime</div>
      <div class="card-value mono">
        {{ snapshot ? formatDuration(snapshot.codex_totals.seconds_running) : "—" }}
      </div>
      <div class="card-meta">Ended + live session time</div>
    </div>

    <div class="card">
      <div class="card-label">Rate Limits</div>
      <div class="card-value" style="font-size: 18px; padding-top: 4px">
        {{ rateLimitSummary.label }}
      </div>
      <div class="card-meta truncate" :title="rateLimitSummary.detail">
        {{ rateLimitSummary.detail }}
      </div>
    </div>
  </section>
</template>
