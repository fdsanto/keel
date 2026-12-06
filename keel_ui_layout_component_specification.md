# Keel — UI Layout & Component Specification

## 1. Visual Language & Design System
- **Theme:** Dark-mode first, high-density operations aesthetic (inspired by Linear / Datadog / Vercel).
- **Palette (Tailwind / shadcn/ui):**
  - Canvas: `bg-zinc-950`, Surface/Cards: `bg-zinc-900`, Borders: `border-zinc-800`.
  - Monospace (`font-mono`) for all IDs, webhook URLs, HMAC secrets, service names, and timestamps.
  - **Semantic Status Colors:**
    - `Prod` badge / P0 Symptom / Error: `red-500`
    - `Staging` badge / Paused Auto-Heal / Warning: `amber-500`
    - `QA` badge / Change Event: `blue-500`
    - Healthy / Connected / Resolved: `emerald-500`
    - Disabled / Notify Only: `zinc-500`

---

## 2. Global App Shell

### Left Sidebar (Fixed, `w-60`)
- **Header:** Keel wordmark + subtle version/status dot.
- **Primary Navigation:**
  1. `Incident Timeline` (`/`)
  2. `Integrations` (`/integrations`)
  3. `Policies & Guardrails` (`/guardrails`)
  4. `Simulator` (`/simulator`)
- **Footer:**
  - `Manage Environments` button (opens a modal to create/edit environments, set `slug`, and configure the per-environment `slackChannelId`).

### Sticky Top Bar (`h-14`, `border-b border-zinc-800`)
- **Left — Environment Switcher (`Select` dropdown):**
  - Displays active environment (`QA`, `Staging`, `Prod`) with a color-coded dot.
  - When `Prod` is active, apply a subtle `border-red-500/40 bg-red-950/20` highlight to the switcher so operators never mistake Prod for Staging.
  - Switching environments refreshes all views and scopes all API calls to the selected `environmentId`.
- **Right — Global Kill Switch (`Pause Auto-Heal`):**
  - Prominent toggle switch + label: `Auto-Heal: Active` (emerald) vs. `Auto-Heal: Paused` (amber).
  - Unpausing in `Prod` requires a confirmation `AlertDialog`.
- **Conditional Banner (directly below Top Bar):**
  - When `Environment.autoHealPaused === true`, render a full-width `bg-amber-500/10 border-b border-amber-500/30` banner:
    > *"Auto-Heal is PAUSED for **[Env Name]**. All automated policies are currently downgraded to Notify Only."* + `[Resume]` button.

---

## 3. Integrations View (`/integrations`)

Use a tabbed layout (`Tabs`) at the top of the page: **`Connectors`** | **`Service Aliases`** | **`Live Event Inspector`**.

### Tab A: Connectors (Default)
Grouped into 4 sections with a responsive 3-column card grid (`grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4`):
1. **Symptom Sources:** Sentry, Datadog, AWS SNS
2. **Flags & Config:** LaunchDarkly, Custom Webhooks
3. **Code, Deploys & Cloud:** GitHub, ArgoCD / K8s, AWS EventBridge
4. **Action UI:** Slack

**Each Connector Card displays:**
- Vendor icon + name + category subtitle.
- Status badge: `Connected` (emerald), `Not Configured` (zinc), `Disabled` (zinc), or `Auth Error` (red).
- Metadata line: `Last event: 4m ago` (or `No events received`).
- Action button: `Configure` (opens the Slide-Over Drawer).

**Connector Configuration Slide-Over Drawer (`Sheet`, `w-[480px]`):**
1. **Header:** Connector name + Environment badge (`Scoped to: Prod`) + `Enabled` toggle switch.
2. **Webhook Ingestion Block** (for webhook-based connectors):
   - **Endpoint URL:** Read-only monospace input (`/api/webhooks/[envSlug]/[connector]`) with 1-click **Copy** button.
   - **HMAC Secret:** Masked password input with **Reveal**, **Copy**, and **Rotate Secret** buttons (`Rotate` requires confirmation and warns that old signatures will fail immediately).
3. **Credentials Block:**
   - Connector-specific fields (e.g., LaunchDarkly API Key, GitHub PAT/App credentials, ArgoCD URL & Token, Slack Bot Token & Channel ID).
   - Stored secrets display as masked placeholders (`••••••••`) once saved; never re-expose raw credentials in GET responses.
4. **Footer:** `Test Connection` button (pings vendor API or validates config) + `Save Changes` primary button.

### Tab B: Service Aliases (`ServiceAlias` Mapper)
- **Inline Creation Bar:** `[Source Select]` + `[External Name Input, e.g. checkout-prod]` → `[Canonical Service Input, e.g. checkout]` + `[Add Alias]` button.
- **Data Table:** Columns: `Source`, `External Name` (mono), `Canonical Service` (mono), `Actions` (`Delete`).

### Tab C: Live Event Inspector
- **Filter Bar:** Filter by `Source`, `Type` (`Symptom` | `Change`), and `Status` (`200 OK` | `401 Invalid HMAC` | `200 Duplicate`).
- **Event Table (Last 50 incoming requests):**
  - Columns: `Timestamp`, `Status Badge`, `Source`, `External ID`, `Resolved Service`, `Summary`.
  - Clicking any row expands a collapsible JSON viewer showing the raw payload and normalized Keel event side-by-side.

---

## 4. Policies & Guardrails View (`/guardrails`)

Stacked two-section layout designed for zero-ambiguity safety controls.

### Section 1: Circuit Breakers & Safety Limits (Top Card)
Two-column grid inside a single `Card`:
- **Automated Rollback Rate Limit:**
  - Inline numeric controls: `Max [ 2 ] automated rollbacks per service per [ 60 ] minutes.`
- **Post-Rollback Cooldown:**
  - `Lock automation if 5-minute health check fails.` (Toggle + cooldown duration input).
- **Hard-Blocked Stateful Guardrail (Read-Only Callout):**
  - Subtle `bg-zinc-900 border-zinc-800` info strip noting that `stateful === true` and `reversible === false` actions (DB migrations, RDS/DynamoDB, IAM, Kafka offset resets, Redis `FLUSHDB`) are permanently blocked from `Auto-Heal` at the engine level.

### Section 2: Connector × Action Policy Matrix (Main Table)
- **Toolbar:** Search input + Connector filter dropdown + `Save Matrix` button (enabled when rows have unsaved changes).
- **Table Columns:**
  1. **Connector:** Icon + name (e.g., `LaunchDarkly`, `ArgoCD`).
  2. **Action:** Human label + monospace `actionName` (e.g., `Toggle Flag Off` / `toggle_flag_off`). If `defaultStateful === true`, show a lock icon + `Stateful` badge.
  3. **Autonomy Mode (`Select`):**
     - `Disabled`
     - `Notify Only` *(default)*
     - `1-Click Approve`
     - `Auto-Heal` *(disabled with tooltip `"Hard-blocked: stateful actions cannot auto-heal"` if `defaultStateful === true`)*
  4. **Min Confidence:** Slider + numeric badge (`0–100`, default `80`). Visually dimmed/disabled unless Mode is `Auto-Heal`.
  5. **Approver Group:** Optional Slack User Group ID input (e.g., `S01234567`). Active when Mode is `1-Click Approve`.
- **Prod Safety Confirmation:**
  - Saving any policy change that promotes an action to `Auto-Heal` while `Prod` is active opens an `AlertDialog` listing the exact actions being promoted before committing.

---

## 5. Empty, Loading, & Error States
- **Empty Environment (`/integrations`):** If zero connectors are enabled in the active environment, display a compact 3-step onboarding checklist banner at the top: `1. Connect a Symptom Source (Sentry) → 2. Connect a Change Source (LaunchDarkly) → 3. Set Slack Channel`.
- **HMAC Failure Alert:** If the Live Event Inspector records 3+ `401 Invalid HMAC` errors for a connector in the last 15 minutes, surface an `Auth Error` badge on that connector's card with a link to inspect the failed requests.
- **Loading States:** Use skeleton rows/cards matching exact table/grid heights to prevent layout shift when switching environments.