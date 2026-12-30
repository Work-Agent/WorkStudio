# Titan

> A desktop workbench that treats working material as a first-class citizen: manage every asset in a project space from a single screen, and let AI reason across all of it and act intelligently; people and AI read and write the same real content, deliverables stay where they live, and verification happens on the object itself.

![license](https://img.shields.io/badge/license-MIT-blue) ![node](https://img.shields.io/badge/node-%3E%3D22.12-brightgreen) ![platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey)

[简体中文](./README.md) | **English**

> This document covers the requirements and key modules: why working material scatters across tools, how three claims respond, how the domain model, product shape and overall architecture follow, and finally the extension surfaces, state and communication, and development workflow. It answers why Titan is what it is and how its key modules are designed; implementation details live in the code.
>
> The systematic design is in [`docs/architecture.md`](./docs/architecture.md): scopes · data models · contracts · App runtime · lists / views / resources / capabilities · extensions · acceptance. This document covers requirements and key modules; that one is the systematic design; the two do not overlap.

## Download

[![Download](https://img.shields.io/badge/Download-Releases-2ea44f?style=for-the-badge)](https://github.com/Work-Agent/WorkStudio/releases/latest)

The button opens the Releases page; pick the asset for your platform from the latest release: `WorkStudio-mac-arm64.dmg` (Apple Silicon) or `WorkStudio-mac-x64.dmg` (Intel) for macOS, `WorkStudio-win-x64.exe` for Windows, `WorkStudio-linux-x86_64.AppImage` for Linux.

Users in mainland China can download from the Tencent Cloud COS mirror instead; the URLs are permanent and track each release:

| Platform              | Installer                          | Download                                                                                                                     |
| --------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| macOS (Apple silicon) | `WorkStudio-mac-arm64.dmg`         | [Download](https://esim-sdk-release-usa-1301618848.cos.accelerate.myqcloud.com/data/latest/WorkStudio-mac-arm64.dmg)         |
| macOS (Intel)         | `WorkStudio-mac-x64.dmg`           | [Download](https://esim-sdk-release-usa-1301618848.cos.accelerate.myqcloud.com/data/latest/WorkStudio-mac-x64.dmg)           |
| Windows (x64)         | `WorkStudio-win-x64.exe`           | [Download](https://esim-sdk-release-usa-1301618848.cos.accelerate.myqcloud.com/data/latest/WorkStudio-win-x64.exe)           |
| Linux (AppImage)      | `WorkStudio-linux-x86_64.AppImage` | [Download](https://esim-sdk-release-usa-1301618848.cos.accelerate.myqcloud.com/data/latest/WorkStudio-linux-x86_64.AppImage) |
| Linux (deb)           | `WorkStudio-linux-amd64.deb`       | [Download](https://esim-sdk-release-usa-1301618848.cos.accelerate.myqcloud.com/data/latest/WorkStudio-linux-amd64.deb)       |
| Linux (rpm)           | `WorkStudio-linux-x86_64.rpm`      | [Download](https://esim-sdk-release-usa-1301618848.cos.accelerate.myqcloud.com/data/latest/WorkStudio-linux-x86_64.rpm)      |

Choose Updates in the far-left navigation to check for, download, and install a new version. Automatic updates are enabled by default. The app checks for and downloads new versions in the background at startup. While the app is running, it checks every hour and highlights Updates when a newer version is available. The update source defaults to the COS mirror and can be switched to GitHub Releases.

## 1. Where we are

### 1.1 How vertical agents differ

| Dimension      | Personal Agent      | Coding Agent            | Work Agent (this project)                           |
| -------------- | ------------------- | ----------------------- | --------------------------------------------------- |
| Material       | Few sources, cloud  | Single code base        | Many sources, many formats, uneven permissions      |
| Content        | Text / chat         | Executable, verifiable  | Content + data (data exposed as schema only)        |
| Goal           | Finish a task       | Change code correctly   | Complete business operations within rules           |
| Execution path | Retrieve + generate | Generate → run → verify | Orchestrate deterministic tools, no code generation |

### 1.2 Problem analysis: the gap in both workarounds

Fragmentation in daily work concentrates along five dimensions: source, format, version, permission and context. They are the shape of the work, not a defect. The real cost is convergence: one deliverable passes through six stages — gather, understand, execute, deliver, trace and secure — and at every stage a person must find, convert, cross-check and confirm again.

The actions are neither reusable nor traceable, so the cost scales with the number of tasks (×N). Neither existing answer lowers it: without a workbench, all six costs are borne by the person; with a coding agent, the six costs are rewritten as one programming task.

#### Five dimensions: one deliverable, five identities

| Dimension  | What coexists in one task                                                          | Action each crossing adds | Cost without convergence                                                                    |
| ---------- | ---------------------------------------------------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------- |
| Source     | Local folders, cloud shares, business systems, web pages, email                    | Locate                    | You cannot find it all, nor tell whether you did                                            |
| Format     | docx, xlsx, pdf, email, web pages, canvases                                        | Convert                   | Converting to text or a screenshot loses table relations, hierarchy, comments and revisions |
| Version    | Final, final(2), system export, mail copy, cloud copy                              | Compare                   | No authoritative version; you edit a stale file and notice afterwards                       |
| Permission | Cloud links, system roles, mailbox delegation, directory ACLs                      | Confirm                   | Visibility is confirmed by hand; permissions narrow only per directory                      |
| Context    | Templates, approval rules, departmental definitions, verbal agreements, precedents | Restate                   | Every task re-learns them; what is learned is recorded nowhere                              |

#### Six costs: every stage makes the person converge again

| Stage      | What the person does without convergence                                                                                                    | What it costs                                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Gather     | Searches all five entry points; downloaded, saved-as and attached copies coexist                                                            | Cannot find it all or tell whether it did; works on a stale copy                                                |
| Understand | Opens six formats six ways; converts to text or screenshots; business data exists only as UI; rules live in documents and verbal agreements | Judgement shifts with the tool; table relations, comments and revisions vanish; rules are re-learned every task |
| Execute    | The person is the process engine: copying, comparing, filling and submitting across UIs; no idempotency, no serialization                   | Steps cannot be replayed; retries duplicate records; later writes overwrite earlier ones                        |
| Deliver    | Output lands as a file and is carried back; export → edit → import round trips                                                              | Styles, formulas, hyperlinks and revisions break                                                                |
| Trace      | Cannot say which material and which version a conclusion rested on; operations are scattered across logs                                    | Review means redoing the work; a handover starts from zero                                                      |
| Security   | Material moves as attachments, share links and screenshots; permissions are per directory; redaction is manual                              | No record of who saw it; no expiry, no evidence for compliance                                                  |

The six stages are not one-off: every new task starts again at gather, actions do not accumulate, and the process cannot be traced, so cost grows linearly with the number of tasks.

#### Two workarounds: the cost only changes payer

| Workaround     | Who pays       | What the cost becomes                                         | Where it falls short                                                                                       |
| -------------- | -------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| A No workbench | The person     | All six stages redone by hand                                 | The person becomes the process engine; actions are neither reusable nor traceable                          |
| B Coding agent | Model + person | The six stages become a script: generate → run → human checks | Parsing, field mapping, write-back and verification are the script's job; ordinary users cannot confirm it |

B does not remove the six stages; it adds one round of programming to each: every source type needs its own parser, field mapping is guessed, write-back lands as files or simulated clicks, failures surface as stack traces, and correctness depends on reading the script.

#### Consolidation

| Pain cluster                          | Missing capability                                                                                  | Claim it maps to                   |
| ------------------------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------- |
| Gather, understand, deliver, security | Material has one identity, is interpreted once, and is written through one channel                  | **One resource pipeline**          |
| Execute, deliver                      | One state, one entry point for human operations and AI execution, writes never overwrite each other | **One state tree, one projection** |
| Trace, reuse and barrier              | Content is read, edited and verified in place, with actions recorded                                | **Content surfaces stand alone**   |

The five dimensions stay the same; what changes is who pays for convergence — A leaves it to the person, B turns it into programming. Titan collects it into a pipeline.

### 1.3 Three design claims

| Claim                              | Mechanism                                                                                                                            | Problem it removes                                               |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| **One resource pipeline**          | Workspace material is registered uniformly and interpreted once; people, pages and AI share one read/write channel                   | Multiple read/write stacks, format coupling, uncontrolled copies |
| **One state tree, one projection** | The main process holds the only state; manual operations and AI execution use the same entry point; the UI only consumes projections | Overwritten writes, two logics for human and AI, drifting state  |
| **Content surfaces stand alone**   | Tab content is always a native view, so people read, edit and verify in place                                                        | Shell occlusion, late verification                               |

## 2. Domain model

**The aggregate root is the workspace**: it is simultaneously the isolation boundary, the persistence boundary and the regeneration boundary. Below it run two lines — files (the human surface) and sessions (the AI surface) — consuming the same resources.

```
Workspace (aggregate root)
├─ Files
│   ├─ Groups / directories / find (derived, rebuildable)
│   └─ Documents: view · edit · save · search · subscribe
├─ Sessions
│   ├─ Context: system prompt · resource map · selected skill set
│   ├─ Messages and tool calls (truth lives in pi)
│   └─ Runtime: streaming · queue · model tier
├─ Scene: column widths · open-set key · assistant form
└─ View collection: tab order · active slot · pinned slots

Cross-cutting capability
├─ Plugins: resource implementations + pages + lists + actions
├─ Settings: built-in page list
└─ Browser: online pages + automation
```

| Entity           | Identity                        | Source of truth                    | Persistence                 |
| ---------------- | ------------------------------- | ---------------------------------- | --------------------------- |
| Workspace        | Path                            | Workspace registry                 | Self-describing file        |
| Resource         | ref (scheme + authority + path) | Source                             | Source side + derived layer |
| Session          | Session file                    | pi session manager                 | Session file                |
| Plugin           | Plugin id                       | Plugin catalog                     | Plugin root / install dir   |
| Page             | Plugin id or settings page id   | Plugin catalog / settings registry | Page files                  |
| Model and config | provider / model id             | pi settings and credential chain   | Settings file               |

## 3. Product shape

The same resource has three subjects: files say “what I have”, sessions say “what I want to do”, plugins say “what capabilities I have”. The three are not equal — sessions hold no data, plugins hold no identity or state and do not execute directly — so once the primary subject is fixed, the product shape follows:

| Primary subject | Role     | Question the product answers                               | Shape           | Where the other two sit                          |
| --------------- | -------- | ---------------------------------------------------------- | --------------- | ------------------------------------------------ |
| Files           | Person   | What material do I have, and how do I process it           | **Studio**      | Sessions are the process, plugins are extensions |
| Sessions        | AI       | What am I doing, and which material do I need on the way   | Chat            | Files are context, plugins are tools             |
| Plugins         | Extender | What capabilities do I have, what desktop can be assembled | Virtual desktop | Files and sessions become capability windows     |

All three paths work; they serve different jobs. This project chooses Studio:

1. **The deliverable is material, not conversation.** A job delivers documents, spreadsheets and records in systems; conversation can be lost, deliverables cannot. With sessions as the primary subject, the deliverable must be carried out of the context a second time.
2. **Verification can only happen on the object.** Correctness is confirmed by a person on the final artifact; only when the file is present can it be the same copy, re-readable and verifiable in real time, without inferring from a process log.
3. **Extensions must not pollute state.** With plugins as the primary subject, the product falls back to a set of capability windows, and files and sessions are carved up by capabilities.

The price is a heavier product than a chat box: it needs a workspace, native views, local files and system integration before “AI acts on real material and a person verifies on the spot” holds.

The assistant is the primary workspace control. Files provide the evidence for reviewing deliverables, and plugins supply capabilities for the current workspace.

The workbench follows “material → processing → checking deliverables”:

| Area                 | Responsibility                                                                                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Global navigation    | Return to the workbench, manage plugins, check for updates, switch themes, open settings, sign in or view the account                                              |
| Title bar            | Switch workspaces and layouts, start a task and search. Content search is the default. Combined search matches file names, tasks, loaded mail and business entries |
| Workspace navigation | Open My Work and pinned tabs, resume AI tasks and browse apps and materials. More than five tasks are grouped by last message date                                 |
| Central assistant    | Conversation tabs, execution state, tool steps and deliverables to inspect                                                                                         |
| Right-hand materials | Tabs show My Work, documents, websites, approvals and settings. Add local documents to the assistant composer for review before sending                            |

Plugins fills the workspace beside the global navigation. Returning to the workbench restores the conversation, draft and open document.

Select the workspace name in the title bar to switch projects in place. Use ↗ beside a project to open it in a separate window. If the project is already visible, Titan focuses its window. While testing side by side, open AI Tasks in the title bar to check progress across workspaces. Select a task to return to its conversation and handle a confirmation or question.

Web pages share website sign-ins by default. To test the same site with different accounts, close the web tabs in the target workspace and choose an isolated browser environment from its workspace menu. The workspace then retains its own sign-ins. Web snapshots always belong to the workspace that captured them.

Drag the title bar to move a window between displays. Web pages retain their address and navigation controls in the materials pane.
My Work shows daily work and approval shortcuts, unread mail, recently modified documents and assistant reply previews. Switch directories, configure models or sign in to Simbalink with DingTalk here. The greeting uses the signed-in account’s display name. If the name is missing, the app retrieves it in the background at startup without requiring another scan.

When the DingTalk plugin provides task counts, My Work groups your open assignments by category. Select a category, Overdue or Due Today to view matching tasks.

Business mode gives materials more space by default. AI mode expands the assistant and focus mode hides it. Each workspace remembers the selected split and manual widths.
Closing, rereading, bulk closing, switching workspaces and quitting protect drafts with save/discard/cancel. External changes and failed saves preserve drafts and allow saving a copy.

## 4. Overall architecture

The renderer is a multi-page application: the shell, assistant, overlay, settings and welcome page have independent entries and share the same `window.workStudio` bridge and shared styles. Each page subscribes only to the resources it consumes.

```text
Renderer pages
  shell / assistant / overlay / settings / welcome
        │ window.workStudio
        │ subscribe / command / notify / onUpdate
Runtime
  DomainRegistry · Dispatcher · storage / logging / network adapters
Domains
  workspaces · resources · plugins
  shell · settings
  sessions · models · skills · thinking · extensions · tools · prompts · themes
Domain modules
  workspace: workspace lifecycle (workspaces + resources + lists + plugins)
  shell / settings / agent
Domain adapters
  files · web · sites · plugin ResourceAdapter (claims refs by Claim)
Agent layer
  pi runtime · harness · tools · session persistence
        │ official extension points
     pi SDK
```

- **Domain / Resource is the runtime unit**: domains follow capabilities (workspaces / resources / lists / plugins / shell / settings, plus sessions / models / skills / thinking / extensions / tools / prompts / themes under agent); lifecycle is grouped into four DomainModules — workspace / shell / settings / agent. There is no Capability, controller or separate lifecycle interface.
- **Workspace is a scope, not a domain**: workspace-scoped resources carry the wsId in the resource name (for example `workspace/<wsId>/resources`); the main window switches between workspace views, each subscribed to its own scope.
- **Runtime owns the framework**: DomainRegistry, Dispatcher and storage / logging / network adapters provide cross-domain mechanics and hold no business state.
- **DomainModules own implementations**: the workspace module manages the workspace lifecycle, the resource forest and resource routing; the plugin registry is App-level; shell manages windows / views / layout / theme; settings manages settings / updates; the agent engine lives in a separate Agent layer owned by AgentDomain, split into sessions / models / skills / thinking / extensions / tools / prompts / themes domains.
- **Dependencies are explicit**: DomainModule declares `dependencies`; DomainRegistry starts in topological order and stops in reverse. No DI container.
- **App is the composition root**: it only owns process lifecycle, windows, view providers, IPC and assembly of the four DomainModules.
- **Views have two layers**: window-level system views (assistant / overlay / capture) and content tabs (resource pages / web) are separate; Views only handles hosting, geometry, visibility and stacking.
- **Layout / Scene is a window-level contract**: the main process computes layout; dragging only produces a preview. Committing writes the scene, and DOM and native views consume the same geometry.
- **Lists are a provider pipeline**: documents, sessions, plugins, settings and sites share one provider → snapshot flow; the renderer only consumes snapshots.
- **Settings is a consumer of domains on one page**: every card expands in place, and update state is the `updates` resource of the `settings` domain.
- **IPC logging is built in**: the Dispatcher records request address, origin, duration and result; there is no middleware and input is never logged.
- **Resource pages and the browser are separate**: a resource page is hosted by the content page of the plugin that claims its ref (`plugin://<id>/content?ref=…`); the browser bypasses the pipeline and is navigated directly by the view host.
- **One communication surface**: the renderer uses `workStudio`; resource and plugin pages expose restricted capabilities through `window.extension`; no raw IPC.
- **One-way dependencies**: Renderer → workStudio → Runtime / Domains → Agent layer → pi SDK.

## 5. Extension surfaces

### 5.1 One pipeline, three extensions

Material is addressed and read through one channel only: `ref` is the resource identity, resource routing hands each `ref` to the `ResourceAdapter` that can serve it according to `Claim`, and the resulting entries go to the content page of the plugin that claims the ref for people, or to the model through assistant tools. Writes go through commands only; pages and the assistant share one implementation.

| Layer                 | Marker recognised                                  | Responsibility                                                                                  | Provided by                                               |
| --------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `ref`                 | `scheme://authority/path`                          | Resource identity; `file://`, workspace-relative and absolute paths are normalised at the entry | Framework                                                 |
| `ResourceAdapter`     | `Claim` (extensions / address prefixes + priority) | `ls` / `find` / `read` / `grep` / `open` / `describe`                                           | Built-in adapters (local files / web / sites) and plugins |
| Content page          | The plugin claiming the `ref`                      | Renders and edits through `plugin://<id>/content?ref=…`                                         | Plugins                                                   |
| Local file operations | `file://`                                          | Reveal, open containing folder, copy path, save as, open with default app                       | Framework (`shell/native` commands)                       |

- **Three boundaries do not replace each other**: `file://` is the boundary for local file operations, `ResourceAdapter` is the boundary for resource access, and `Claim` is the boundary for ownership and content-page selection — a resource the assistant can `read` is not therefore a resource that can be saved as a raw file.
- **Structure aggregates, content follows the claimant**: `ls` / `find` run every adapter claiming the same `ref` concurrently and merge duplicates; `read` / `grep` / `open` go to the highest-priority claimant.
- **No claimant is an error**: with no matching `Claim` and no built-in adapter, `read` / `grep` return `not_found`, and opening reports “no plugin claims this resource” rather than fanning out to a generic viewer.
- **The channel is bidirectional**: reading walks down from `ref`; writing has exactly one path — commands.

Plugins, settings and the browser are not three facilities but three positions on this channel: plugins register adapters and claims and ship pages, settings occupy only the page endpoint, the browser bypasses the whole channel. The difference is who owns the code and lifecycle, and where it plugs in.

| Surface      | Position                                                                                                                                         | Owner and lifecycle                     | Extension mode                                 |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------- | ---------------------------------------------- |
| **Plugins**  | Register `ResourceAdapter` + manifest `claims` + ship content / settings pages                                                                   | Installer: installable, removable       | The only extension surface open to the outside |
| **Settings** | Page endpoint only: framework pages, no `ResourceAdapter`                                                                                        | Framework: ships with versions          | Add a page inside the framework                |
| **Browser**  | Full bypass: live view embedded directly; allowlisted domains organised into site collections and synced to the sidecar through the resource map | Framework: does not change with content | Built in, not configured per site              |

```
┌──────────────────────────── Titan ─────────────────────────────┐
│                                                                │
│  Plugins                     Settings             Browser      │
│  installable package         built-in pages       built-in     │
│  ┌────────────────┐        ┌──────────────┐      ┌───────────┐ │
│  │ registration   │        │ settings://  │      │ live page │ │
│  │ + pages        │        │ <id> pages   │      │ automation│ │
│  │ ResourceAdapter│        └──────┬───────┘      └─────┬─────┘ │
│  └───────┬────────┘               │                    │       │
│          │                        │                    │       │
│          └───────────┬────────────┴────────────┬───────┘       │
│                      ▼                         ▼               │
│        resource routing → ResourceAdapter   pages and view host│
└────────────────────────────────────────────────────────────────┘
```

**Boundaries** (the three owners do not overlap):

| Dimension    | Resource routing (framework)                                                | Sidecar (pi + harness)                                                              | Surfaces (plugins · settings · browser)                                                                    |
| ------------ | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Owns         | `ref` normalisation and routing, command table, write path, resource forest | sessions, turns, context, tool orchestration                                        | Plugins: adapters and content pages; settings: pages and list; browser: live view and automation           |
| Does not own | The content itself (truth lives in the source)                              | Resource implementations, pages, state tree                                         | `ref` identity, routing, write path, sessions, other surfaces' belongings                                  |
| Entry        | Resource routing: `ref` → adapter; local operations via `shell/native`      | 5 resource tools (`ls`/`find`/`read`/`grep`/`open`) + `bash` and other action tools | Plugins: SDK registration at load time; settings: `settings.list`; browser: `browser_*` contract           |
| Exit         | Entries with a `locator` / plugin content-page entry                        | Messages and tool calls (truth in pi)                                               | Plugins and settings: page projection + whitelisted commands; browser: snapshot files and site collections |

- **Through the facade only**: neither the sidecar nor pages touch the file system or source protocols; plugin implementations are called by routing and never drive the sidecar in reverse.
- **Identity is not outsourced**: `ref`, routing and the write path belong to the framework; plugins only declare `claims` and `ResourceAdapter`, they do not create an identity space.
- **Pages stay inside**: plugin pages have no Node, do not connect to pi directly, and only get projections and whitelisted commands.
- **Capability is exposed as tools**: plugins add no code execution for the model; capability appears as deterministic commands, and the sidecar only orchestrates.
- **Live views connect directly**: the browser is navigated by the view host and never enters resource routing; web pages return to the resource forest only as snapshot files.

### 5.2 Browser: a full bypass

An online system has already done “fetch → interpret → present” on the server; the deliverable is a rendered page. Re-interpreting it on the client only yields a degraded copy of the same result. So online systems do not re-run resource routing; the browser embeds the live view directly — no `ref`, no `ResourceAdapter`, no plugin content page.

```
Live (bypasses plugin content pages):
URL ─► view host ─► WebContentsView navigation (shared browser session) ─► live view (for people)
                                                                         └ snapshot Markdown ─► sites/<domain>/

Action (bypasses resource routing):
intent ─► automation click / type / submit ─► the site itself completes it

Into the resource map (bypasses ResourceAdapter):
sites/<domain>/*.md (already Markdown) ─► site collection: domain → logical path folders → pages
                                         └─► resource map ─► sidecar (visible next turn)

A person's entry (bypasses plugin content pages):
site entry (title + URL) ─► view host ─► WebContentsView navigation ─► live view (the real page)
```

| Step      | Browser                            | Plugin resources                                       |
| --------- | ---------------------------------- | ------------------------------------------------------ |
| Fetch     | Navigation                         | `ls` / `find` of the `ResourceAdapter`                 |
| Interpret | The site itself (server + engine)  | `read` / `grep` of the claiming `ResourceAdapter`      |
| Structure | Tree: domain → path folders → page | Adapter self-description or workspace file enumeration |
| Selection | None: a single path                | `Claim` → plugin content page                          |
| Write     | Automation drives the site UI      | Commands                                               |

- **Shared session**: all web tabs share one browser session, so login state, cookies and cache stay consistent; temporary tabs and organised site content are the same origin.
- **Direct navigation**: opening a page means the view host tells the WebContentsView to navigate; no prefetch, no decoding, no ref produced, no change subscription.
- **Snapshots bypass plugin content pages**: what the browser hands over is already Markdown and is registered as a document directly, with no interpretation step of its own; searching and sidecar reads use the same path as local documents.
- **People see the live page, the sidecar sees the projection**: a sidebar site entry shows the snapshot's page title and URL; a regular URL page opens in the live view at that URL (activating the tab if it is already open), while a same-URL SPA screen replays `entry + steps` in the live view (reusing the open app tab without reloading documents); clicking it in the sidebar opens the read-only snapshot. The Markdown snapshot (body + accessibility structure) serves the sidecar and the resource map.
- **Snapshots live in an app-managed space**: site content is written under the application-managed `sites/<domain>/`, written only by the browser; the user does not edit it, so there is no “external change” semantics and it does not enter the write queue.
- **Page identity = real URL + logical route**: sites group by `host[:port]` (different ports on the same host are different sites); a regular page derives its route from URL pathname segments; a same-URL iframe SPA screen appends a logical route (click path) from menu navigation. Snapshots form a tree of “domain → logical path folders → pages”, and the resource map is injected along that tree.
- **Both modes share one snapshot model**: URL-addressable pages open by URL with empty `steps`; operation screens record `entry` (start point), `steps` (click / hover sequence) and `fingerprint` (content digest) while keeping the real URL + logical route as identity. Older snapshots without these fields remain readable as URL or virtual-route entries; a failed replay or check falls back to the read-only snapshot.
- **Allowlisted domain = collected domain**: multiple pages under a domain are converted to Markdown and enter the collection; anything outside the list stays a temporary tab, is not written and never enters the resource map.
- **Automation = CDP actions + injected extraction**: click / type / wheel / back go through `webContents.debugger` `Input.*`, screenshots through `Page.captureScreenshot`; web tabs use a desktop Chrome User-Agent matching the current Chromium major on the corresponding platform; selectors accept CSS (default), `text=` and `xpath=` and resolve across same-origin iframes; pages and dropdown/virtual lists scroll through real wheel input (`browser_scroll`), and clicks on not-yet-rendered options auto-scroll the overlay to find them; body text (Readability), accessibility structure and interactivity markers come from injected traversal that also walks same-origin iframes (login forms and shell pages keep their content in child frames), while hidden templates and overlong dynamic links stay out of the body — all built-in modules of the browser capability, shipped with the app, requiring no cooperation from the page.
- **Injection does not alter the site**: extraction and marker layers take effect inside the page and are reverted on close, leaving no persistent side effect; the page still has no bridge and no Node.
- **Automation is sidecar-only**: `browser_*` is the only entry; pages, plugins and commands do not expose this layer. People operate the live view directly, and the tool layer depends only on the action contract.
- **No edit**: a web page has no draft or encoding step; writes happen only inside the site.
- **Local HTML goes to plugin pages**: only the `live` capability selects the browser presentation.
- **Research without tabs**: web search and page reading run server-side through the built-in `web_search` / `web_fetch` tools (relayed to TokenHub via `/v1/tools/search` and `/v1/tools/fetch` on the same gateway as the model), opening no browser tabs; browser automation is reserved for pages that require the user's view, login, interaction, JavaScript rendering, or display in the browser panel. External content is treated as untrusted data, results carry source URLs, and the tools are hidden from the model when credentials are unavailable.

#### Snapshot files

One site page maps to one Markdown file, written in three parts at once:

```text
---
url: https://example.com/reports/2026-q1
title: Q1 2026 business review
route: ["reports", "2026-q1"]        # only same-URL SPA screens need an explicit route
entry: "https://example.com/reports" # operation start; defaults to url for URL pages
steps: [{"type":"click","label":"Q1 2026","role":"menuitem","selector":"[id=\"report-q1\"]"}]  # operation screens only
fingerprint: "9f2c4a1b7d0e5c33"      # content digest to verify replay lands on the same screen
excerpt: Revenue, cost and gross margin by quarter……
domain: example.com
capturedAt: 2026-04-02T09:31:00Z
---

<Readability body>

## Accessibility structure

main   "Business review"   #content > main
button "Export"            button.export
table  "Quarterly compare" table:nth-of-type(1)
```

| Part          | Content                                                                                                                                           | Used by                                                                   |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Front matter  | `url` · Readability `title` / `excerpt` · `route` (SPA screens) · `entry` / `steps` / `fingerprint` (operation screens) · `domain` · `capturedAt` | Collection rows (title + URL), open target, identity dedupe, replay check |
| Body          | Markdown body extracted by Readability                                                                                                            | Sidecar context, search                                                   |
| Accessibility | role · name · selector of landmarks / heading levels / interactive elements                                                                       | Automation targeting, structure verification                              |

- **Snapshot filenames** combine the last path or route segment's slug with an identity hash. Site crawls deduplicate pages by origin and path. Individually saved pages use the full URL, including the query and fragment, to distinguish records. Menu screens that share a URL are saved separately by their full logical route.
- **The body is a projection, not the source**: it is never used for write-back and is not a reading surface for people; site content is changed only on the site, and people look at the live page.
- **The accessibility section is an index**: the sidecar takes only the body by default and reads the tail when it needs to target or verify structure.
- **Each part has an owner**: `url` is the only proof for returning to the online page; Readability provides readable body and summary; the accessibility structure lets automation avoid guessing positions visually.
- **Operation screens replay**: `steps` records the action (`click` / `hover`), accessible label and role, CSS selector and owning frame; replay uses real mouse events, reuses the open tab and never reloads documents. Single-page re-crawl keeps the same identity; legacy virtual screens without `steps` fall back to a site re-crawl.
- **Tools address snapshots accurately**: `sites://` `ls` entries and `read` / `grep` results carry `snapshotType`, `route`, `entry`, `steps`, `fingerprint` and a unique locator; `open` opens the matching read-only snapshot; `browser_open` with a snapshot ref replays `entry + steps` live; `browser_read` / `browser_save` expose and preserve operation-screen identity.

### 5.3 Plugins: resource adapters and content pages

A plugin hooks into resources at two places: the manifest `claims` declare which `ref`s it claims (extensions / address prefixes + priority), `resources` exported by `definePlugin` register `ResourceAdapter`s that provide read access, and `pages.content` provides the content page. The framework only routes and never interprets formats; online pages do not enter this channel (see 5.2).

```
Read:
ref ─► resource routing (normalise ref, find claimants by Claim)
    ─► ResourceAdapter (ls / find / read / grep / open)
    ─► entries (with locator) or an open target (ref + locator)
           ├ content page ─► plugin://<id>/content?ref=… (render / edit)
           └ assistant    ─► read / grep results enter context

Write:
command ─► plugin implementation ─► data update ─► broadcast (subscribers refresh)
```

| Item            | Responsibility                                                                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resource`      | Manifest `claims`: extensions / prefixes + priority; conflicts on the same `ref` take the highest `priority`, ties go to the earlier registration |
| `adapter`       | `ls` / `find` / `read` / `grep` / `open` / `describe`; `read` and `grep` are required                                                             |
| `page`          | The content page is supplied by the plugin claiming the `ref`; the host only opens the tab and hands in `ref` / `locator`                         |
| `resourceGroup` | Sidebar resource trees contributed by the plugin; share the `ResourceNode` contract with system groups                                            |
| `action`        | Address-bar action                                                                                                                                |
| `command`       | Writes and business operations; one implementation for the assistant and pages                                                                    |

- **Capabilities are implemented on demand**: a content-only adapter may omit `ls` / `find` (the framework enumerates the workspace path), but it must implement `read` and `grep`.
- **Claim and capability are separate**: `Claim` only decides content-page ownership, while the adapter decides whether content can be read; a plugin that can open a file does not necessarily let the assistant read it in full, and vice versa — verify both (contract tests cover Claim / open / read / grep).
- **Two kinds of page, two owners**: `pages.content` is the resource page whose address and key are generated by the framework as `plugin://<id>/content?ref=…`; `pages.settings` is a plugin configuration / detail page — the page comes from the plugin, but its list, entry and `ref` belong to settings (Settings → Plugins, install details). Both share the same page loading and whitelist bridge.

Key decisions:

- **`ref` is identity**: `scheme://authority/path`; it carries no format, outlet or presentation. `file://`, workspace-relative and absolute paths normalise to an absolute `file://` at the routing entry, and page addresses, tab identity, subscription keys and command arguments all use the normalised form.
- **`Claim` is ownership**: extensions / prefixes + priority; the framework never sniffs bytes or probes content.
- **Opening follows the claimant**: the claiming adapter's `open` first resolves an open target, then page routing builds `plugin://<id>/content?ref=…`; with no claimant it fails (“no plugin claims this resource”) instead of falling back to a generic viewer.
- **Writes are commands only**: plugin writes, page actions and assistant execution share one command implementation, so cancellation, authorisation and auditing have a single place.
- **Assistant reads are a resource exit**: `ls` / `find` aggregate all claimants; `read` / `grep` / `open` go to the highest-priority claimant and never scan the file system — what comes in is a ref selected by the resource map, what goes out is entries with a locator.
- **Local files fall back to a built-in adapter**: `file://` is claimed by the built-in adapter, so local files are always `read` / `grep`-able; when a plugin claims the extension, assistant reads route to that plugin adapter.

Minimal integration example (manifest `claims` + `definePlugin`):

```json
// package.json → workstudio
{
  "id": "markdown-editor",
  "claims": [{ "extensions": ["md", "markdown"], "priority": 20 }],
  "pages": { "content": "dist/page/index.html" }
}
```

```ts
// dist/engine.js
import { definePlugin } from '@work-studio/sdk';

export const workstudio = definePlugin({
  resources: {
    // the key is a resource name inside the plugin domain; adapters share manifest claims
    markdown: {
      async read(ref) {
        // entries must carry a locator; this example only shows the contract shape
        return [{ locator: `${ref}#L1`, title: ref, text: '' }];
      },
      async grep(ref, query) {
        return [];
      },
      // without open, the host opens by ref: plugin://<id>/content?ref=…
    },
  },
  commands: {
    // writes and business operations: target ref, content and authorisation go through commands
  },
});
```

#### Plugin packages, zip, and the install catalog

A plugin is a self-contained directory: the `workstudio` field in `package.json` declares id / label / pages / skills / claims / permissions; `exports["./workstudio"]` points to the `definePlugin` ESM entry, and `commands.json` is generated by the build. Plugins ship as zip files, one plugin per zip. Plugins that need to read workspace sessions or call the host's models declare each capability in `permissions` with its purpose and impact when disabled. The Plugins list renders a switch per permission; every permission is enabled by default after install or upgrade and can be turned off by the user, and calls to undeclared or disabled permissions are rejected.

```text
plugin-docx.zip
├── package.json
├── dist/engine.js
├── commands.json
├── dist/page/...
└── node_modules/        # optional; the plugin bundles its own dependencies
```

| Source       | Syntax                                             | Where it lands                                |
| ------------ | -------------------------------------------------- | --------------------------------------------- |
| Remote zip   | `https://.../plugin.zip#sha256=...`                | `<appData>/plugins/installed/<id>/`           |
| Local zip    | `~/Downloads/plugin.zip`                           | `<appData>/plugins/installed/<id>/`           |
| Local folder | Absolute path                                      | Copied to `installed/<id>/`; source untouched |
| Registry     | `catalog:<id>`, with URL and sha256 from the entry | `<appData>/plugins/installed/<id>/`           |

**The install catalog is a separate registry** (Work Studio Plugin Registry), no longer kept in the app source tree:

- One JSON entry per plugin; CI validates fields, id, version and sha256, then generates `index.json` on merge;
- Entry fields: `id` / `name` / `description` / `version` / `source` / `sha256` / `repo` / `tags` / `category`; `source` must be a self-contained zip and `sha256` pins the exact artifact;
- The app loads the cached catalog at startup and checks for updates in the background immediately and every four hours. Background checks use conditional requests when possible. Opening the plugin panel or refreshing manually forces a fresh fetch of `index.json`. If the fetch fails, the app keeps the cached catalog and marks it as stale.
- The catalog is for discovery only: installation always trusts the zip manifest, and the catalog id must match the manifest id;
- Each channel publishes a self-consistent `index.json`: entries in the COS mirror point `source` at zips inside the mirror, while the GitHub channel points at Releases. The app downloads the entry URL as-is and never rewrites it;
- The registry marks plugins that ship with the installer with `builtin: true`. Packaging downloads each entry, verifies sha256, and places it under `out/plugins/`. Startup seeds it into `installed/`. Built-in ids accept their catalog updates and bundled recovery packages. The plugin manager can restore a missing or damaged built-in plugin offline while keeping its data;
- The Plugins badge counts installed plugins with newer versions. Save your work and close the relevant plugin pages before updating individual plugins or choosing Update All. Updates run one at a time. A failure is reported without blocking other updates. Cancelling stops the remaining updates.

The registry contract is in [`docs/plugin-registry.md`](./docs/plugin-registry.md).

Install pipeline:

```text
source (catalog:<id> / URL / zip / directory)
  ─► download ─► verify sha256 ─► unpack ─► validate manifest / entry / commands.json
  ─► staging ─► atomically replace installed/<id> ─► activate
```

- **The directory is the source of truth**: no `installed.json`; startup scans `installed/<id>/package.json` and reads id, version and pages from the package;
- **Broken packages stay visible**: parse failures or a manifest id mismatch are kept as `broken` and can still be uninstalled;
- **Install and load are reported separately**: commit means the package has been atomically swapped into `installed/<id>`; an activation failure keeps the package with an error and supports reload or uninstall; a failed install restores the previous version;
- **Atomic replacement**: the old package moves to `recovery/` before the new one is swapped in; interrupted swaps are restored at startup;
- **Remote artifacts must pin sha256**: registry entries carry it, manual URLs use `#sha256=`, local zips are hashed but not compared;
- **Zip is self-contained**: dependencies are bundled into `dist` or shipped as `node_modules`; nothing runs npm at install time;
- **Dev build and installer are separate profiles**: the judgement is “is it packaged” plus the build flavor — Titan uses the `WorkStudio` runtime profile (`com.qingo.workstudio`), while source runs (`pnpm dev`, `electron .`, `preview`) and the Titan Dev bundles produced by local `pnpm package` / `make` use the `WorkStudio Dev` runtime profile (`com.qingo.workstudio.dev`), and an explicit `--user-data-dir` wins. The release flow stamps the shipping flavor (`wsFlavor: release`); without that stamp the build is treated as a dev build. The profile directory (userData, Chromium data, logs, data-root pointer) is resolved once and the two profiles never overlap; business data can still be overridden with `--data-dir` / `WA_DATA_DIR`;
- **One plugin directory**: `<appData>/plugins/` holds only `installed/`, `staging/`, `recovery/`, `tmp/`, `data/`, `catalog/`; independent of workspaces and separate from pi resources under `agent/`;
- **Uninstall**: revoke registrations, close plugin pages, delete the package directory; configuration is kept by default and removed only with an explicit purge;
- **Tasks belong to the current process**: byte progress, verification, commit and activation are reported by phase; cancellation only applies before commit; no resume across restarts;
- **Hot install/uninstall**: changes take effect immediately; the ESM module body stays in process memory, and reload uses a new module URL to obtain a fresh instance — a known limitation.

### 5.4 Settings: endpoint only

Settings does not touch resource routing: no `ResourceAdapter`, no `Claim` — only pages and a list. It hosts two kinds of page: framework built-ins and plugin settings pages.

- **Framework built-ins**: list and pages both owned by the main process, with the page directory separate from plugin pages;
- **Plugin settings pages**: the page is supplied by the plugin (`settings` entry) and manages that plugin's configuration; opened from the plugin management in Settings and available as the plugin home after installation;
- `settings.list` projects the built-in list; plugin settings pages are reached from the plugin management in Settings, and `views.open({ type: 'settings' })` opens by ref;
- **The ref carries its own scheme**: built-ins are `settings://<id>`, plugin settings pages are `settings://plugin.<id>`; the tab set, address bar and page sessions all recognise it by ref;
- Physical loading shares the `app://page` protocol, preload bridge, theme broadcast and session lifecycle with plugin pages;
- Adding a built-in page = one page + one list entry; plugin settings pages follow the plugin version; neither enters installation or trust flows on its own;
- **Model and config page**: a newly added custom model is written with `compat.supportsDeveloperRole: false` by default, since third-party endpoints generally accept only the `system` instruction role; existing model entries are never rewritten or migrated.
- Pages read only their own partition and whitelisted commands, never connecting to sources directly.

| Settings entry             | User task                                                                                                                                                                                                                                                                                          |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Appearance                 | Black (pure black default), Graphite, Porcelain and Mist; follow the system with separate light/dark choices; shared editor font size                                                                                                                                                              |
| Preferences                | Distinguish app defaults from workspace overrides; restore inheritance and protect unsaved form changes                                                                                                                                                                                            |
| Model connections          | Account providers are pinned on top; models are grouped under providers; sign-in opens the auth/login page and the provider redirects to a loopback callback, so the main process exchanges the token; only providers without a declared auth page take an API key; sign-out clears the credential |
| Account                    | Manage Titan sign-in, check sync status and submit diagnostics. Enterprise sessions automatically report app and company plugin versions, Agent usage counts and sanitized diagnostics.                                                                                                            |
| Capabilities               | Keep document plugins, skills and assistant extensions distinct, with their sources, scopes and actual runtime states                                                                                                                                                                              |
| Resource diagnostics       | Use the sidebar's source state, counts and errors; reveal registry details on demand                                                                                                                                                                                                               |
| Storage, About and updates | Common locations and version status first; advanced paths on demand                                                                                                                                                                                                                                |

Appearance is an app preference that survives workspace changes and restarts. The shell, built-in pages, assistant and editors stay in sync. Websites and document previews retain their own colors; third-party pages can still receive light/dark themes. Zoom applies as a persisted percentage to content views while the shell layout stays unscaled; Ctrl+wheel and the View menu adjust it and Ctrl+0 restores 100%.

## 6. State and communication

### 6.1 Three levels of state

| Level         | Owns                                                                                                                                       | Lifetime       | Persistence                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------- | --------------------------------------------------------------------------------- |
| **App**       | model catalog, credentials, plugin installs, Pi packages, global settings, system views, workspace list, active workspace                  | process        | `agentDir` / official credential chain                                            |
| **Workspace** | project settings, resource forest, resource routing, tab views, UI scene, page/write sessions, session index, browser policy, derived data | open workspace | `workspace.json` / `ui-state.json` / `settings.json` / `sessions/` / `resources/` |
| **Session**   | pi runtime, messages, turns, queue, context (resource-map version, AGENTS, skill activation)                                               | session        | `sessions/*.jsonl`                                                                |

- **The app manages workspace lifecycles**: each workspace is visible in one window at a time. When you switch projects or close one window, background tasks continue and tabs, layouts, and sessions stay available as long as another workspace window remains open. Removing a workspace or closing the last workspace window releases the corresponding views.
- **Session truth lives in pi**: switching delegates to pi; Titan keeps only the projection, and skill activation is resolved per session context.
- **Resources, pages and skills are loading modes**: App loads global resources, the workspace loads workspace resources, the session activates; all directories live under the app-private data directory, never `~/.pi` or the real workspace `.pi`.
- **Capability scopes**: assistant extensions retain Pi package user/project configuration; skill enablement belongs to a workspace, while the turn selection limits the current request.
- **Switch semantics**: switching workspaces loads or restores the selected workbench. Switching sessions delegates to pi and rebinds the event bridge.
- **Task state**: the assistant reports running, stopping, stopped, unconfirmed, failed and ended from actual execution. Stopping waits for runtime confirmation and does not undo completed file operations. Retry sends the original request again; potential side effects require checking existing results first. Execution ending does not mean the deliverables have been reviewed.
- **Install state**: downloads show actual byte progress, followed by separate validation, installation and loading stages. Cancellation waits for the current step. Failures support retry or changing the source; integrity failures require a different source. The sidebar retains access to the current task while management pages change; closing waits for cancellation confirmation. Progress belongs to the current process and does not promise restart resumption.

### 6.2 Communication

| Channel                  | Direction                     | Semantics                                                                  |
| ------------------------ | ----------------------------- | -------------------------------------------------------------------------- |
| `workStudio.subscribe`   | renderer → main               | Subscribe `(domain, resource)`, return a snapshot and keep pushing updates |
| `workStudio.unsubscribe` | renderer → main               | Cancel a subscription                                                      |
| `workStudio.command`     | renderer → main               | Command with a reply: `ok/data` or an error                                |
| `workStudio.notify`      | renderer → main               | Command without a reply                                                    |
| `workStudio.onUpdate`    | main → renderer               | snapshot / patch / event frames                                            |
| `window.extension`       | resource / plugin page → main | Restricted resource-page commands and content bus                          |

- **snapshot / patch / event**: subscription returns a full snapshot first; later frames carry only changes. A resource is the smallest unit of subscription and push.
- **Command acknowledgement**: `command` always returns an `ok` envelope; `notify` does not wait.
- **Content pages**: resource and plugin pages only expose `window.extension`; internally they use workStudio resource commands and `ws:bus` for content delivery, saving, reloading and actions.
- **Single writer**: the renderer never mutates main-process state directly; pages have no Node and no raw IPC.
- **Switch semantics**: workspace views subscribe to their own scope. Switching sessions rebinds the corresponding agent runtime, with subscriptions cleaned up when their views close.

## 7. Development

### 7.1 Environment and startup

- Node.js ≥ 22.12, pnpm ≥ 12

```bash
pnpm install
pnpm dev      # development mode (Vite HMR)
```

On its very first launch the installer has no workspace yet, so it opens a native directory panel (which is also how macOS grants folder access); cancelling falls back to `~/WorkStudio`, created on demand. The filesystem root is never registered as a workspace — an app launched from Finder starts with `/` as its cwd. Development mode uses the repository directory as the workspace.

The first install downloads the Electron binary. If that download is slow or fails, use a mirror or a proxy before running `pnpm install` (mainland China mirror settings are documented in the [Chinese README](./README.md#71-环境与启动)):

```bash
export ELECTRON_MIRROR=<your mirror>
pnpm install
```

If `Error: Electron uninstall` appears, or `node_modules/electron/path.txt` is empty, the binary provisioning step was skipped (e.g. `--ignore-scripts`). Electron 44 no longer ships its own install script, so the download is handled by this project's `postinstall`; re-run it once:

```bash
node node_modules/electron/install.js
```

Deployment settings for the built-in web tools (`web_search` / `web_fetch`) are not exposed to the model; by default they reuse the preset provider's gateway and login credential (`simbalink`, the same TokenHub API key as the model):

| Environment variable                                               | Default                                | Description                                          |
| ------------------------------------------------------------------ | -------------------------------------- | ---------------------------------------------------- |
| `WS_WEB_TOOLS_SEARCH` / `WS_WEB_TOOLS_FETCH`                       | enabled                                | Set to `0` / `off` to disable the corresponding tool |
| `WS_WEB_TOOLS_BASE_URL` / `WS_WEB_TOOLS_API_KEY`                   | preset provider gateway and credential | Override the web tools gateway URL and API key       |
| `WS_WEB_TOOLS_MAX_QUERIES` / `WS_WEB_TOOLS_RESULT_LIMIT`           | 4 / 8                                  | Max queries per call and max returned sources        |
| `WS_WEB_TOOLS_SUMMARY_CHARS` / `WS_WEB_TOOLS_FETCH_CHARS`          | 600 / 16000                            | Max characters per summary and per fetched page      |
| `WS_WEB_TOOLS_SEARCH_TIMEOUT_MS` / `WS_WEB_TOOLS_FETCH_TIMEOUT_MS` | 20000 / 30000                          | Search and fetch request timeouts                    |
| `WS_WEB_TOOLS_SEARCH_INTERVAL_MS`                                  | 200                                    | Minimum gap between serialized searches (rate limit) |
| `WS_WEB_TOOLS_MAX_RESPONSE_BYTES`                                  | 5 MiB                                  | Max response size per call                           |

### 7.2 Scripts

| Command               | Description                                                                 |
| --------------------- | --------------------------------------------------------------------------- |
| `pnpm dev`            | Development mode with Vite HMR                                              |
| `pnpm dev:plugins`    | Sync builtin plugins, then start development mode                           |
| `pnpm run build`      | Compile main / preload / renderer into `out/`, no packaging                 |
| `pnpm run preview`    | Start the app from built output (verify production build)                   |
| `pnpm run package`    | Package an unpacked app directory into `dist/`                              |
| `pnpm plugins:sync`   | Sync registry `builtin` plugins into `out/plugins/`                         |
| `pnpm plugins:mirror` | Mirror registry plugin zips and `index.json` to COS (needs COS credentials) |
| `pnpm icons`          | Regenerate platform icons and bitmaps from `build/icon.svg`                 |
| `pnpm run make`       | Build the installer for the current platform into `dist/`                   |
| `pnpm run release`    | Build and publish (needs publish credentials)                               |
| `pnpm run typecheck`  | TypeScript type check                                                       |
| `pnpm run lint`       | oxlint + oxfmt checks                                                       |
| `pnpm run lint:fix`   | Auto-fix style issues                                                       |
| `pnpm run verify`     | Run the same checks as CI (typecheck / lint / build)                        |

`pnpm verify` runs `typecheck → lint → build`, the same order as the CI `js` job.

`package` / `make` produce Titan Dev, with the macOS bundle filename `WorkStudio Dev.app` and application ID `com.qingo.workstudio.dev`, so data, keychain entries and system identity never touch the shipping app. Installers only come from `release` and the Release workflow.

### 7.3 Project layout

```
├── src/
│   ├── main/
│   │   ├── app.ts / index.ts      # composition root / Electron entry
│   │   ├── runtime/               # DomainRegistry / Dispatcher / storage / log / net
│   │   ├── domains/               # workspaces / resources / plugins / shell / settings / agent
│   │   └── agent/                 # Agent layer: pi runtime / harness / tools / sessions
│   ├── preload/                   # preload contracts for pages and content views
│   ├── renderer/
│   │   ├── pages/                 # shell / assistant / overlay / settings / welcome
│   │   └── shared/                # cross-page API, domains and styles
│   └── shared/                    # types and styles shared by main / renderer
├── scripts/                       # release, built-in plugin sync and icon scripts
├── build/                         # app icons: icon.svg is the design source, the rest is generated
├── RELEASING.md                   # release and SDK publishing rules
├── docs/                          # systematic design (architecture / plugin-registry)
├── electron.vite.config.ts        # build config for main / preload / renderer
├── electron-builder.yml           # packaging config (targets, fuses, signing)
└── tsconfig.json
```

### 7.4 Build and packaging

- Build output `out/{main,preload,renderer}` and packaging output `dist/` are not committed.
- The design source for app icons is `build/icon.svg`; `pnpm icons` generates `icon.icns` / `icon.ico` / `icons/*.png` plus `icon.png` for the dev Dock. Generated files are committed, so packaging and CI need no rasterizer (regenerating needs `rsvg-convert`).
- To see built-in plugins in local development, run `pnpm plugins:sync` once (needs network, proxy allowed): `out/plugins/` is written only by that script (cleared before each sync), and neither `pnpm build` nor `pnpm dev` touches it.
- macOS builds are signed with a **Developer ID Application** certificate (hardened runtime + notarization): local builds discover the certificate from the keychain (create it in Apple Developer and import first); CI imports the p12 from secrets in the Release workflow. Fuses rewrite the binary and electron-builder re-signs afterwards. Signing is a prerequisite for in-app silent updates — Squirrel.Mac verifies that the update bundle's code signature matches the running app (Team ID); ad-hoc signed copies cannot silently upgrade to a signed version.
- Installers are produced on the matching platform (or in CI): a macOS host builds mac targets only by default; Windows / Linux targets belong to CI.

Releases are triggered by a tag: the tag version must match `version` in `package.json`, otherwise the packaging jobs fail.

```bash
# 1. bump version in package.json to match the tag you are about to create
git commit -am "chore: release v0.1.1"
git push

# 2. create and push the tag, which triggers the Release workflow
git tag v0.1.1
git push origin v0.1.1
```

The workflow first runs the same verify as CI (typecheck / lint / build), then packages on macOS (a single dual-arch job producing the one `latest-mac.yml` update feed), Windows and Linux, and collects everything into the GitHub Release for that tag. A tag containing `-` (e.g. `v0.2.0-beta.1`) is marked as a prerelease and does not become the release the download button points at. Once the workflows are merged, pushing the first tag produces the first Release. With COS credentials configured, installers are also mirrored to Tencent Cloud COS so users in mainland China can switch the update source.

The macOS build requires the following repository Actions secrets:

| Secret                        | Description                                                     |
| ----------------------------- | --------------------------------------------------------------- |
| `MAC_CERTIFICATE`             | base64-encoded Developer ID Application certificate (.p12)      |
| `MAC_CERT_PASSWORD`           | The password set when exporting the p12                         |
| `APPLE_ID`                    | Apple ID email (for notarization)                               |
| `APPLE_APP_SPECIFIC_PASSWORD` | App-specific password from appleid.apple.com (for notarization) |
| `APPLE_TEAM_ID`               | Team ID (for notarization)                                      |

After packaging, CI verifies the signing identity (Developer ID Application) and the Gatekeeper verdict, so a missing notarization credential or an ad-hoc fallback fails the build instead of shipping an installer that cannot update silently. Local manual packaging does not inject notarization credentials, so it signs but does not notarize.

The mainland-China mirror is optional: configure `COS_SECRET_ID` / `COS_SECRET_KEY` (Tencent Cloud COS credentials). Without them the mirror upload is skipped and only the GitHub Release is published.

The Updates button in the global navigation can check for, download, and install a new version directly. Supported builds restart to install, and other builds open the system installer. In automatic mode, checks and downloads at startup happen in the background. While running, the app checks every hour in the background and highlights Updates when a new version is available. Manual mode is also available. The default source is the Tencent Cloud COS mirror, with GitHub Releases available as an alternative. Both sources perform silent replacement via electron-updater (zip on macOS, exe on Windows, AppImage on Linux); the COS mirror uses `data/latest.json` to locate the version directory, which also hosts `latest*.yml` and the installers, all publicly readable, with permanent download URLs under `data/latest/`. Installations from deb / rpm cannot self-update. The first upgrade from an ad-hoc build requires installing a signed build manually once.

### 7.5 Stack

- [Electron 44](https://www.electronjs.org/)
- [electron-vite 6](https://electron-vite.org/) (build)
- [electron-builder 26](https://www.electron.build/) (packaging)
- [Vite 8](https://vite.dev/)
- [TypeScript 6](https://www.typescriptlang.org/)
- [oxlint](https://oxc.rs/) / [oxfmt](https://oxc.rs/)
