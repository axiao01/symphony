---
tracker:
  kind: linear
  provider:
    endpoint: https://api.linear.app/graphql
    api_key: $LINEAR_API_KEY
    project_slug: my-project-slug
    # Optional filters & tuning:
    # assignee: alice@example.com
    # timeout_ms: 30000
    # page_size: 50
  required_labels: []
  active_states:
    - Todo
    - In Progress
  terminal_states:
    - Closed
    - Cancelled
    - Canceled
    - Duplicate
    - Done

polling:
  interval_ms: 30000

workspace:
  # Supports ~ and $VAR expansion; relative paths resolve relative to WORKFLOW.md
  root: ~/symphony_workspaces

hooks:
  timeout_ms: 60000
  after_create: |
    git clone --depth 1 https://github.com/your-org/your-repo.git .
  before_run: |
    git fetch origin && git status --short
  after_run: |
    git status --short
  before_remove: |
    echo "Cleaning up workspace"

agent:
  max_concurrent_agents: 5
  max_turns: 20
  max_retry_backoff_ms: 300000
  max_concurrent_agents_by_state:
    todo: 2
    in progress: 4

codex:
  command: codex app-server
  approval_policy: never
  thread_sandbox: workspace-write
  turn_sandbox_policy:
    type: workspaceWrite
  turn_timeout_ms: 3600000
  read_timeout_ms: 5000
  stall_timeout_ms: 300000

# Optional HTTP Server Extension (Section 13.7)
server:
  host: 127.0.0.1
  port: 8080
---
You are working on Linear issue **{{ issue.identifier }}**: {{ issue.title }}.

{% if attempt %}
This is retry/continuation attempt #{{ attempt }}. Inspect the existing workspace before making further changes.
{% endif %}

## Issue Details
- **State**: {{ issue.state }}
- **Priority**: {{ issue.priority | default: "unassigned" }}
- **URL**: {{ issue.url | default: "n/a" }}
- **Labels**: {% if issue.labels.size > 0 %}{{ issue.labels | join: ", " }}{% else %}none{% endif %}

## Description
{{ issue.description | default: "No description provided." }}

## Instructions
1. Review the codebase in this isolated per-issue workspace.
2. Implement the requested change with automated tests.
3. Run the repository's build, lint, and test checks before finishing.
4. Use the `linear_graphql` tool to post a concise summary comment and transition the issue to your team's handoff state (for example `Human Review`) once ready.
