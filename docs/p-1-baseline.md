# P-1 现状核查与协议冻结记录

> 依据：`docs/skill-plugin-ask-optimization.md` §14.3 / §14.4
>
> 核查基线：分支 `fix/skill-loading-ask-prompt`，提交 `a67b142`；`@earendil-works/pi-coding-agent ^1.2.0`；Node 22；Electron 44。
>
> 取证原则：只以真实代码与已有测试为依据，不根据设计文档或注释推断。

## 结论摘要

| 工单     | 核查对象                             | 决策                                                                  | 后续阶段 |
| -------- | ------------------------------------ | --------------------------------------------------------------------- | -------- |
| ARCH-001 | Skill ResourceLoader 与现有加载机制  | 复用 pi loader，扩展宿主 `SkillsManager`，不新建独立 Skill Registry   | P0 / P3  |
| ARCH-002 | Skill Activation 与 Session 生命周期 | 保留 `applyActiveSkills` 唯一写入点，补齐目录级资源读取授权与状态口径 | P0       |
| ARCH-003 | Plugin Registry 与命令注册           | 保留现有注册与暴露三态，`activeOwners` 明确为暴露门                   | P2       |
| ARCH-004 | Authorization 与 Grant               | 拆分 `commandAccessOf` 内部纯函数，顺序冻结，订阅权限逐字段审查       | P2       |
| ARCH-005 | Ask Tool / AskHost / IPC             | 保留 AskHost 核心，补 fail-closed、Turn 级限制、AbortSignal、校验加固 | P1       |
| ARCH-006 | Prompt 构建与 Skill 注入             | 保留注入链路；`askGuideBlocks()` 与正则过滤在 P3 且先解决正文可读性   | P3       |
| ARCH-007 | 现有测试与兼容性                     | 建立回归基线：补 unit 测试脚本与 Ask / Authorization 单测             | P0 前置  |

---

## ARCH-001 Skill ResourceLoader 与现有加载机制

### 现状证据

| 环节         | 证据                                                                                                                                                                                                                                      |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 技能目录来源 | `src/main/plugin/manager.ts#skillSources`：插件清单静态 `skills` 目录 + `lifecycle.runtimeSkillPaths` 运行时目录；两者都要求目录内存在 `SKILL.md`，运行时目录还必须在插件 `dataDir` 内                                                    |
| 传入 pi      | `src/main/domains/agent/module.ts:798`（`additionalSkillPaths`、`skillOwner`）→ `runtime/session-agent.ts:887-903`（保存同一数组引用、`additionalSkillPaths`、`skillOwner`）→ `runtime/session.ts:83-135`                                 |
| pi 装载      | `node_modules/@earendil-works/pi-coding-agent/dist/core/resource-loader.js:624-645`：`loadSkills({ cwd, agentDir, skillPaths, includeDefaults: false })`，结果交 `skillsOverride`；`agentDir` 为 App 数据根（`runtime/agent-app.ts:166`） |
| 宿主抽取     | `runtime/harness/skills.ts#registerLoaded`：按 `skillOwner` 归因插件、读 `## 提问建议`、生成装载诊断                                                                                                                                      |
| 过滤         | `harness/skills.ts#filterSkills` → `isVisible`：`disabled` 一律剔除；插件技能必须在 `active`                                                                                                                                              |
| 路径改写     | `runtime/session.ts:110-120`：`filePath` 转为 `file://`                                                                                                                                                                                   |
| 元数据消费   | pi 解析 frontmatter（`name` / `description` / `disableModelInvocation`）；宿主只额外使用 `path`、`sourceInfo.scope/source`；`version` / `tags` / `capabilities` / `ask_policy` 目前未被消费                                               |
| 重载         | `session-agent.ts:746-765`：`reloadResources()` 原地 `splice` `skillPaths` 后 `session.reload()`；流式中置 `pendingReload`                                                                                                                |
| 重建         | `session-agent.ts:769-792`：`rebuildForSkills()` 重建 runtime 并保留会话文件                                                                                                                                                              |
| 缓存         | pi 每次 reload 重新读盘；宿主无技能资源缓存层                                                                                                                                                                                             |

### 差异分析

1. **目标架构的 Skill Registry 接口**（`discover/get/getResource/list`）与现有“pi loader + `SkillsManager` + `SkillsState`”职责重叠；新增独立 Registry 会与 `skillsOverride` 重复。
2. **已发现缺口（本次核查新发现）**：`syncSkills()` 只把 `SKILL.md` 的精确路径交给 `tools.allowRead`（`module.ts:1170`），而 `workspace-files.ts#pathOf` 的 `allowed` 是**精确路径集合**（`workspace-files.ts:66-70, 356-359`）。插件技能目录位于 App 数据目录（工作区外），因此 **`references/`、`examples/` 当前无法被 `read` 工具读取**，渐进式加载 L2 尚不成立。
3. 元数据没有 `version` / `capabilities` / `tags`，目标中的 L0 匹配与按版本缓存暂无输入。
4. 无资源读取大小与路径穿越约束（依赖 `workspace-files` 的 `isWithin` 校验；技能目录本身当前未开放，故也未暴露穿越风险）。

### 决策结论

- 不新增独立 Skill Registry；`SKILL.md` 元数据统一经 pi loader 产出，由 `SkillsManager` 登记为技能目录（catalog）。
- `skillsOverride` 是技能装载与过滤的唯一入口，不在别处再解析技能目录。
- P0 在现有结构上扩展：只解析可选 frontmatter 字段（缺省不影响加载）；同时把技能目录前缀加入 read allowlist（限定目录内、禁止 `..` 与符号链接越界）。
- P3 才评估 references/examples 的资源读取约束（单次大小上限、版本缓存）。

### 验收标准

- 现有插件技能（`skills/` 与 `runtimeSkillPaths`）装载结果、诊断、默认选中行为不变（回归 `e2e/cases/plugin-skills.ts` 通过）。
- 技能目录内 `references/*.md` 可被 `read` 读取；目录外路径与 `../` 仍被拒绝（新增单测）。
- 新增可选 frontmatter 字段缺失时装载不失败，诊断不新增 error。

---

## ARCH-002 Skill Activation 与 Session 生命周期

### 现状证据

| 环节           | 证据                                                                                                                                                                                                   |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 状态载体       | `domains/agent/domains.ts:1901-1923`：`SkillsState { active, disabled, catalog, sources, picked }`，按工作区存于 `module.ts:147-153`                                                                   |
| 唯一写入点     | `domains.ts:1996-2022#applyActiveSkills`：改 `active`/`picked` → `skillsRef().setActive` → `reloadResources()` → `onChanged`（撤销等待中的授权卡）                                                     |
| 入口 1         | `agent/skills setActive`（`domains.ts:2065-2090`）；CLI 只接受逗号串，空名由 tool 拒绝                                                                                                                 |
| 入口 2         | `session.prompt` 的 `activeSkills`：`domains.ts:561-570#applyPromptSkills`，在 `promptSession` 发送前调用（`domains.ts:672`）；UI 发送时带 `selectedSkills`（`renderer/pages/assistant/main.tsx:801`） |
| 启用/禁用      | `agent/skills setEnabled`（`domains.ts:2091-2121`）：禁用时同步 `setDisabled` + `setActive`，并 `reloadResources`                                                                                      |
| 默认值         | `module.ts:1224-1238#applyDefaultSkills`：`picked === false` 时插件技能全选，之后不再覆盖                                                                                                              |
| 目录同步       | `module.ts:1155-1177#syncSkills`：catalog 投影、技能路径 allowRead、`applyDefaultSkills`、发布快照                                                                                                     |
| 插件热更新     | `module.ts:402-425#refreshSkillsForPlugin`：重新 `reloadResources`                                                                                                                                     |
| 运行时重载边界 | `session-agent.ts:746-765`：流式中置 `pendingReload`，回合结束重放（由 `runtime` 在轮末调用）；`rebuildForSkills` 用于目录增删                                                                         |
| 清理           | 工作区移除：`module.ts:1051-1054` 清 `skillsByWorkspace` 与 `app.forgetSkills`；dispose：`module.ts:1370` 附近全清                                                                                     |
| 会话上下文     | `session-agent.ts:211-213#skillsRef`；`expandSkillCommand`（`session-agent.ts:487-505`）展开 `/skill:<name>`                                                                                           |

### 差异分析

1. 目标生命周期六态（Discovered / Available / Active / Suspended / Disabled / Unavailable）与现有二态（`active` / `disabled`）+ 目录 + 诊断存在映射关系，但语义不同；`Suspended` 没有对应实现，也无业务入口。
2. `picked` 是现有产品语义（用户是否亲手选择过），目标文档未提及，必须保留，否则破坏“取消勾选后不被默认值覆盖”。
3. `SkillsManager` 的 `disabled` 只在 `setEnabled` 时从 `SkillsState` 同步；新会话/新工作区的 `SkillsManager` 初始 `disabled` 为空（`runtime/agent-app.ts:126-136` 新建实例），存在状态不同步风险（当前 `disabled` 非持久化，重启即空）。
4. `syncSkills` 只同步 `catalog` 的 `name/description/pluginId/path/askGuide`，丢失 `enabled/active`（由快照另行投影），无误。

### 决策结论

- 冻结状态集与映射（不新增 `Suspended` 运行时状态）：

  | 目标状态               | 现有实现口径                                                             |
  | ---------------------- | ------------------------------------------------------------------------ |
  | Discovered / Available | 已装载且未激活：`catalog` 中存在、`active` 不含                          |
  | Active                 | 插件技能在 `active` 且不在 `disabled`；非插件技能恒可见（不进 `active`） |
  | Disabled               | 在 `disabled`（优先于 active；禁用时同时移出 active）                    |
  | Unavailable            | 未进入 `catalog` 且 `diagnostics` 有 error（加载失败、path 不存在）      |
  | Suspended              | 本轮不引入；临时停用通过 `setActive` 缩减会话集实现                      |

- 保留 `applyActiveSkills` 唯一写入点、`picked` 语义、默认全开策略。
- `SkillsManager` 的 `disabled` 在每次 `syncSkills` 时从 `SkillsState` 全量对齐，消除新建实例不同步。
- Turn 级“会话可见技能集”不做持久化，随会话上下文解析。

### 验收标准

- `agent/skills setActive` 与 `session.prompt.activeSkills` 仍为唯一两条入口，任一入口调用后：快照 `active`、运行时可见技能、`activeOwners` 三者一致（新增单测断言三者同步）。
- `picked === false` 默认全开、`picked === true` 不被覆盖（现有 e2e + 新增单测）。
- 禁用后技能不可见、其插件命令返回 `skill-inactive`；重新启用后恢复（e2e `plugin.skills` 扩展用例）。

---

## ARCH-003 Plugin Registry 与命令注册

### 现状证据

| 环节           | 证据                                                                                                                                                                                                                         |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 命令注册       | `src/main/plugin/manager.ts:337-420`：`exposureOf`（`expose.agent` true/false/缺省）、`normalizeMaxGrant`（非法按 `once`）、`ownerHasSkills`（清单技能目录存在 `SKILL.md` 即算有技能，**只看静态目录，不含运行时技能目录**） |
| SDK 构建期约束 | `packages/sdk/src/build.ts:110-116`：`expose.agent === true` 要求插件有技能；`agent === false` 不得声明 `maxGrant`                                                                                                           |
| 命令表投影     | `src/main/domains/agent/tools.ts:282-310#commandList`：过滤 `workspaceManagement`、工作区越界、`commandAccessOf(..., mode: 'peek')`                                                                                          |
| 执行入口       | `tools.ts:400-440#bash` → `registry.dispatchCommand`；`needs-grant` 走 `authorizeAndRetry`（`tools.ts:465-556`）                                                                                                             |
| 技能门数据源   | `tools.ts:195#bindSkillOwners` 由 `module.ts:245` 绑定为 `app.skillsFor(id).activeOwners()`；`contextOf`（`tools.ts:445-465`）把 `origin.skills` 注入命令上下文                                                              |
| 拒绝文案       | `registry/authorization.ts:79-97`：`skill-inactive` 区分 `ownerHasSkills === false`（插件没有技能）与“先启用技能”提示                                                                                                        |
| 当前引用关系   | 一个技能归属唯一 `pluginId`（`skillOwner` 路径前缀）；`activeOwners()` 返回可见技能所属插件 id 集合；**不校验具体技能名与命令的对应关系**，激活该插件任一技能即可见全部该插件命令                                            |

### 差异分析

1. 目标文档提出 `PluginCommandDefinition.access.exposure: 'skill-required' | 'always'` 与 `grant: 'none' | 'read' | 'write' | 'sensitive'`；现有实现为 `expose.agent: true|false|缺省` + `maxGrant: once|session|always`，语义等价但字段不同。
2. `ownerHasSkills` 未统计运行时技能目录：使用 `runtimeSkillPaths` 且清单无 `skills` 的插件会被误判为“没有技能”，拒绝文案不准确。
3. 技能 → 命令为**插件粒度**而非命令粒度：`capabilities` 声明目前不存在，短期无法做“技能只暴露部分命令”的细粒度门。
4. “Skill 停用后正在执行的命令”：当前无中断机制，执行已开始则运行完成；停用只影响后续 dispatch。

### 决策结论

- 保留现有命令注册入口、三态暴露与 `maxGrant`，**不新增** `access.exposure/grant` 字段，避免同时改动 SDK 静态描述与宿主校验；在文档语义层做映射：`expose.agent === true → 免授权（可被 maxGrant 收紧）`、缺省 → 可见需授权、`false → 隐藏`。
- 冻结引用语义：
  - 技能与插件为多对一归属（一个技能只属一个插件），插件可被多个技能引用（多对多关系在插件侧）。
  - 同一插件任一技能激活即该插件 owner 激活；命令暴露按 owner 粒度，不做单技能到单命令的映射（列为 P2 之后的演进项，不进本轮）。
  - 技能停用不中断已在执行的命令，只影响后续 dispatch。
  - 系统命令与插件命令策略完全独立：系统命令缺省开放、`agentExposed: false` 才拒绝、无技能门、不弹授权卡。
- P2 修正 `ownerHasSkills`：清单技能目录与运行时技能目录任一存在即算有技能（仅影响文案与诊断）。

### 验收标准

- 未激活技能时插件命令不出现在 `command_list` / `ws --help`，调用返回 `skill-inactive`（单测覆盖 `commandAccessOf`）。
- 激活任一技能后该插件非 `agent:false` 命令进入命令视图；`needs-grant` 与 `skill-inactive` 不可混淆（现有单测/新增单测）。
- 无技能的插件不贡献任何助手命令，拒绝文案不再误报 `ownerHasSkills=false`。

---

## ARCH-004 Authorization 与 Grant

### 现状证据

| 环节           | 证据                                                                                                                                                                                                                 |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 准入判定       | `src/main/registry/command.ts:135-190#commandAccessOf`：单函数内混排系统/插件、暴露、技能门、常驻 grant、一次性 grant、可见性                                                                                        |
| 拒绝与文案     | `registry/authorization.ts:47-100#commandDenialOf`：工作区归属 → 工具来源限制（工作区管理、`commandAccessOf dispatch`）→ 视图来源（同插件域、`shell/native` 白名单、`shell/views open` 插件 URL、`title/closeSelf`） |
| 订阅鉴权       | `authorization.ts:154-180#subscriptionDenialOf`：插件只能订阅自身域；外部网页无订阅；内容页仅自身 ref 与 `workspace/<ws>/<ref>`；`shell/appearance` 放行；`agent/providers` 与 `agent/provider/*` 对所有插件放行     |
| Grant 存储     | `registry/grant-store.ts`：`session` 内存按 `workspaceId + command` 键、`always` 持久化到用户设置、`once` 按输入指纹且 TTL 5 分钟（先消费后校验）；`always` 载入 fail-closed                                         |
| 签名与版本失效 | `CommandEntry.commandSignature` / `pluginVersion`；`grant-store.ts#matches` 校验签名与版本；`authorizeAndRetry` 等卡期间签名变化则拒绝（`tools.ts:524-541`）                                                         |
| 可信来源       | `origin.skills` 只来自宿主闭包（`tools.ts#contextOf`）；`origin.type` / `viewType` / `pluginId` 由宿主构造                                                                                                           |
| 二次校验       | 每次 `dispatchCommand` 内部调用 `commandDenialOf`（含 `mode: 'dispatch'`），不信任之前的 `command_list` 结果                                                                                                         |
| 权限卡         | `runtime/permission-host.ts`；`answerPermission` 仅助手页可应答（`domains.ts:1186-1200`）                                                                                                                            |

### 差异分析

1. `commandAccessOf` 把技能暴露门、暴露三态、常驻/一次性 grant 混在一个函数中，测试只能整体断言，难以定位失败原因。
2. 订阅鉴权中 `agent/provider/*` 无条件放行，且返回整快照，未做字段级过滤（目标 S-12 / 文档 §8 要求的凭证隔离尚未实现）。
3. `parsePluginUrl(target)?.id === pluginId` 仅校验插件 id，协议白名单依赖 `parsePluginUrl` 自身的 scheme 校验（未在本轮展开验证，列为 P2 审查项）。
4. `workspaceManagement`、`outsideWorkspace` 与 `commandAccessOf` 顺序分散在 `authorization.ts` 与 `command.ts` 两处，文档化不足。

### 决策结论

- 权限判断顺序冻结如下（后续 P2 只做内部分解，不改变顺序）：
  1. 来源可信：`origin` 由宿主构造，`origin.skills` 由 `activeOwners()` 注入，模型与插件不可传入。
  2. 工作区归属：`outsideWorkspace` 命中 → 拒绝。
  3. 来源类型分叉：`tool` 禁 `workspaceManagement`；`view` 按同插件域/白名单；`service` 保持既有能力。
  4. 系统命令：`agentExposed !== false` → 允许；无技能门、无 grant 卡。
  5. 插件命令：`agentExposure === 'deny'` → `not-exposed`（不可见、不可调用）。
  6. 技能暴露门：`activeOwners` 不含 `owner` → `skill-inactive`（不可见、不可调用；`visible=false`）。
  7. 常驻 grant：`session` / `always` 且在 `maxGrant` 内 → 允许。
  8. 免授权暴露：`agentExposure === 'allow'` 且 `maxGrant === 'always'` → 允许。
  9. 一次性 grant：仅 `dispatch` 模式按输入指纹消费 `once` → 允许。
  10. 否则 `needs-grant`（`visible=true`、`allowed=false`）→ 授权卡批准后写入 grant（范围 ≤ `maxGrant`）并只重试一次；等待期间签名变化则拒绝并撤销未使用的 `once`。

- P2 把 `commandAccessOf` 内部拆为纯函数：`evaluateSkillExposure`、`evaluateGrantRequirement`、`evaluateWorkspaceScope`、`evaluateOriginPermission`、`evaluateCommandAuthorization`，出口签名不变。
- 订阅与 provider 快照在 P2 做字段级过滤；`parsePluginUrl` scheme 白名单与 `shell/views open` 参数校验列入 P2 审查。
- 不改变 `once` 5 分钟 TTL、`maxGrant` 比较与签名失效规则。

### 验收标准

- 权限矩阵单测：Inactive+Granted → denied(skill-inactive)；Active+Missing → needs-grant；Active+Granted → allowed；Active+Denied → denied；Unknown+Granted → denied。
- 顺序测试：同时命中工作区越界与技能门时返回工作区拒绝；`peek` 不消费 `once`。
- 视图/订阅审查用例覆盖：跨插件命令、外部网页订阅、`agent/provider/*` 字段过滤。

---

## ARCH-005 Ask Tool / AskHost / IPC

### 现状证据

| 环节       | 证据                                                                                                                                                                                                                                                      |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------- |
| 契约类型   | `src/shared/types.ts:698-746`：`AskRequest.about { skill?, domain? }`、`AskStatus`（5 类，无 `rejected`）、`AskAnswer`、`PendingAsk`、`AskGuideStatus`                                                                                                    |
| 硬校验     | `runtime/ask-host.ts:22-58#validateAskRequest`：题数 1–4、题 `id/title` 必填且 id 唯一、选项 2–6、选项 `value/label` 必填；**未校验** `timeoutMs`（`NaN`/负数/0 → `timeoutMs > 0` 为假 → 不建定时器，等于无限等待）、`title`/`id` 长度、`about`、重复打开 |
| Host 状态  | `ask-host.ts:100-195`：`byId` + `byWorkspace`（工作区单 pending）、`skips`（`workspaceId\|domain ?? skill` 连续跳过 2 次静默）、`open/answer/cancel/cancelAll/settle`；`settle` 幂等、清 timer、按 status 更新 skip                                       |
| 缺少的能力 | 无 `AbortSignal`、无 Turn 级计数、无 `disposeWorkspace`（只有 `cancel`/`cancelAll`）、无请求深拷贝（`open` 直接保存调用方 `request` 对象）                                                                                                                |
| 闸门       | `domains/agent/module.ts:454-481#openAsk`：`validateAskRequest` → `about.skill` 优先，否则用 `about.domain` 反查 `skillOfDomain`（无可见技能 → `ask-not-allowed`）→ `askGuideOf(skill)` 必须 `ok` → `asks.open`                                           |
| 闸门缺口   | `about` 缺失时 `skill` 为 `null`，直接进入 `asks.open`（**fail-open**）；显式 `about.skill` 不校验 `isVisible`（`askGuideOf` 不看激活/禁用）                                                                                                              |
| Tool 层    | `runtime/tools-extension.ts:160-200`：`ask` 工具 schema（`about`、`questions`、`skippable`、`allowDelegate`、`timeoutMs`），description 重复整套提问规则                                                                                                  |
| 取消链路   | 中止回合：`domains.ts:713-716` 先 `asks.cancel(workspaceId)` 再 `agent.abort()`；切会话/发新消息：`domains.ts:657` reset 跳过计数；工作区移除：`module.ts:1085` `asks.cancel`；模块 dispose：`module.ts:1370` `asks.cancelAll`                            |
| IPC        | 应答：`agent/<ws>/sessions answerAsk`（`domains.ts:1166-1184`，args `id/status/answers(JSON)`，`status` 只允许 `answered                                                                                                                                  | skipped | delegated`）；快照含 `pendingAsk`（`domains.ts:610`）；`onChange`触发`sessionResources.publish`（`module.ts:163-165`） |
| UI         | `renderer/pages/assistant/AssessmentRequest.tsx`、`choice-card.tsx`、`messages.ts` 等消费 `pendingAsk` 并调用 `answerAsk`                                                                                                                                 |

### 差异分析

1. 目标 Schema 的 `requestId / scope{workspaceId,turnId,skillId,domain} / defaultValue / required / description` 与现有 `about` 结构不同：`requestId` 由 Host 自行生成（`ask-${workspaceId}-${seq}`）且不对外；`turnId` 不存在。
2. `rejected` 未进入 Host（与冻结结论一致），但 Tool 层也没有结构化的 `rejected` 返回，目前是抛 `CallFailure`（错误文案）——需要 Tool Result 层承载 `rejected` 语义。
3. Turn 级限制当前只靠 Prompt 文案“one card per turn”，Runtime 只保工作区单 pending；同一回合可以连续开多张卡。
4. Skip scope 取 `domain ?? skill`：同一插件的多个技能会共享静默计数；`delegated/cancelled/timeout` 目前都不增加计数（`settle` 只在 `skipped` 增加、`answered` 清零），与目标语义一致。
5. 取消路径在回合中止时有显式 `asks.cancel`，但 `agent.abort()` 之外的取消入口（如工作区关闭）存在；**无 Tool 侧 AbortSignal**，Owner 顺序依赖调用方先 cancel 再 abort，存在竞态窗口。
6. UI 提交与回合取消并发时，谁先 `settle` 谁生效（实现上天然满足“只结算一次”），但缺少测试固定该行为。

### 决策结论

- 保留 AskHost 核心（单 pending、幂等 settle、跳过静默、超时），不做重写。
- 冻结 Ask 协议（P1 实现）：
  - `AskRequest` 增加 `requestId?`（**由 Runtime 生成并注入，模型不可指定**）；`scope` 由 Runtime 从可信上下文填充（`workspaceId`、`turnId`、解析出的 `skillId`/`domain`），模型输入仍只保留 `about` 语义上的可选线索。
  - Host 终态：`answered | skipped | delegated | cancelled | timeout`；`rejected` 只属于 Tool Result（校验失败、技能闸门拒绝、Turn 限制、`pending-conflict`、`ask-muted`），不创建 Pending、不经过 `settle`。
  - 校验加固：`timeoutMs` 必须为有限整数且在 `[1000, 3_600_000]`，缺省 600000；非法值直接 `rejected`；不提供“关闭超时”入口。`title`/`id` 增加长度上限（`title ≤ 200`、`id ≤ 64`）；`options` 必须为数组。
  - `open()` 对请求做规范化结构拷贝后再存储。
  - 闸门 fail-closed：`about` 缺失或无法解析到技能 → `ask-not-allowed`；`askGuideOf` 校验前先 `isVisible(name)`。
  - Turn 级限制（冻结为**硬约束**）：`AskTurnState { turnId, askCount }` 由 Runtime 按会话回合维护；`askCount >= 1` → Tool Result `rejected(turn-ask-limit)`；工作区单 Pending → `rejected(pending-conflict)`；两种状态分 Map 存储；回合结束释放 Turn State，工作区关闭 `disposeWorkspace` 清理。
  - 取消链路统一：Turn Cancel → Tool AbortSignal → `askHost.open(request, { signal })` → `settle('cancelled')`；`settle` 幂等，竞态先到先结算；终态清理 timer 与 abort listener。
  - Skip scope 改为 `workspaceId + skillId`（无 skillId 时才退化为 `domain`）；`delegated / cancelled / timeout` 不计数；`ASK_SKIP_LIMIT = 2` 不变。
- UI 在 IPC 层保持 `answerAsk` 不变（status 仍为 `answered|skipped|delegated`）；新增 `cancelAsk`（或复用现有 cancel 路径）时按 P1 评估，优先保证 UI 提交与取消竞态有测试。

### 验收标准

- 单测覆盖：非法 `timeoutMs`（`NaN`/`-1`/`0`/`>上限`）→ `rejected`；`about` 缺失 → `ask-not-allowed`；未激活/已禁用技能显式 `about.skill` → `ask-not-allowed`。
- Turn 级：同一 Turn 第二次 `ask` → `rejected(turn-ask-limit)`；新 Turn 可再次提问（单测）。
- 并发：回答与取消竞争、超时与回答竞争，只发生一次结算；终态后无 timer 残留（单测注入时钟）。
- 工作区关闭/模块 dispose 后 `pending` 与 `skips` 为空（单测）。
- e2e `agent.ask` 保持通过。

---

## ARCH-006 Prompt 构建与 Skill 注入

### 现状证据

| 环节         | 证据                                                                                                                                                                                                              |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 主提示       | `runtime/harness/prompts.ts`：`## Tools` 写 “Six tools, nothing else:”（:20-22）只列 ls/find/read/grep/open/bash，无 `ask`；`## Asking the user`（:37 起）又描述 `ask` 工具与规则；`## Skills` 描述技能与命令关系 |
| 技能清单渲染 | pi `core/skills.js:278-310#formatSkillsForPrompt`：XML `<available_skills><skill>…`，只含 `name/description/location`，不含正文                                                                                   |
| 追加提示     | `runtime/session.ts:119-127#appendSystemPromptOverride`：`filterAppendSystemPrompt(base)` + `askGuideBlocks()`；`base` 来自 pi append prompt 文件（`resource-loader.js:482-490`），WorkStudio 未配置该文件时为空  |
| 正则过滤     | `harness/skills.ts:178-190#filterBlock`：按 `## Skill: ` / `### ` / `## ` 标题切分。pi 的技能段是 XML，二者格式不匹配 → 该过滤对技能清单实际不生效（真正过滤已在 `skillsOverride`）                               |
| 资源地图     | `runtime/session.ts:128-136#agentsFilesOverride`：虚拟 `AGENTS.md`（`renderResourceMap`）                                                                                                                         |
| 动态注入 1   | `tools-extension.ts:352-361#before_agent_start`：每轮追加本地时间                                                                                                                                                 |
| 动态注入 2   | `tools-extension.ts:369-386#context_with_system`：每请求追加标签快照（不进 transcript）                                                                                                                           |
| 动态注入 3   | `runtime/turn-context-extension.ts`：插件 `beforeTurn` 上下文 → `module.ts:1180-1215#collectTurnContext`                                                                                                          |
| 技能正文     | `/skill:<name>` 由宿主展开为 `<skill>` 块（`session-agent.ts:487-505`）；其余情况模型用 `read` 读 `file://` 技能文件（受 `allowRead` 限制，见 ARCH-001）                                                          |

### 差异分析

1. **工具数量冲突已定位**：`prompts.ts:22` 声明六工具且不含 `ask`，`Asking the user` 又描述 `ask`；`ask` 实际由 `tools-extension.ts` 注册。
2. Ask 规则在多处重复：`SYSTEM_PROMPT`（Asking 段）、`ask` 工具 description、`askGuideBlocks()` 注入的技能原文；互相约束但不一致（例如闸门缺失时 `SYSTEM_PROMPT` 仍写“调用会被拒绝”）。
3. `askGuideBlocks()` 全量注入激活技能的「提问建议」原文（上限 2048 字/技能，但技能数量无上限）。
4. `filterAppendSystemPrompt` 依赖 Markdown 标题判断归属，属于“用展示格式做运行时判断”，且当前实际是空操作。
5. P3 移除旧注入的前置条件已确认：**（1）Skill 正文可读、工作区外可读 → 部分满足：`SKILL.md` 可读，但 `references/examples` 不可读（见 ARCH-001）；（2）references 未开放；（3）生命周期统一由 `reloadResources` 驱动；（4）pi 不会自动把技能正文注入 Prompt（只注入 XML 元数据）**。

### 决策结论

- 保留注入链路：`SYSTEM_PROMPT` + `agentsFilesOverride` 资源地图 + `appendSystemPromptOverride` + `before_agent_start` / `context_with_system` / 插件 `beforeTurn`。
- `askGuideBlocks()` 不在 P1/P2 删除；P3 前置条件（技能目录 allowlist 放开、references 可读、Skill Context 结构化）满足后再替换为“Skill 资源内的提问策略”。
- P3 修正 `SYSTEM_PROMPT` 结构：`Tool Usage` 分 `Core Tools`（六工具）与 `Interaction Tools`（`ask`），删除与工具/技能规则重复的提问段落；Ask 规则只保留通用协议与“缺节禁问”的兜底句。
- P3 把 `filterAppendSystemPrompt` 从标题正则改为结构化 Skill Context（`{ skillId, version, content }`），并按 `skillId` 选择内容；提示词模板不再作为权限/状态判断来源。
- 任何 Prompt 改动不得改变技能可见性集合（由 `skillsOverride` 决定）。

### 验收标准

- P3 后 `SYSTEM_PROMPT` 工具列表与实际注册工具一一对应（单测断言 `TOOLS` 名单与提示词章节一致）。
- 技能被禁用/未激活时，其「提问建议」与正文都不出现在系统提示中（现有行为 + 新增断言）。
- 移除 `askGuideBlocks()` 后，`agent.ask` 与真实问答链路（闸门、Promise 结算）无回归。

---

## ARCH-007 现有测试与兼容性

### 现状证据

| 类别       | 现状                                                                                                                                                                                         |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 单元测试   | 13 个 `*.test.ts`（`node:test` + `node:assert/strict`）：附件、会话扫描/列表、web 工具、本地文件、插件契约、shared 工具函数；**没有** skills / ask-host / authorization / grant-store 的单测 |
| 单测入口   | 根 `package.json` 只有 `test:e2e*` 脚本，**无 `pnpm test` / unit 脚本**；`pnpm verify` = typecheck + sdk:typecheck + lint + sdk:build + build                                                |
| CI         | `.github/workflows` 仅 `plugin-mirror.yml`、`release.yml` 生效；`ci.yml.disabled`、`linux-package.yml.disabled`                                                                              |
| e2e        | 18 个 spec + `e2e/cases`；与本事相关：`agent.ask`（提问建议目录/诊断/闸门/幂等应答）、`plugin.skills`（技能目录与默认激活）                                                                  |
| 命令/权限  | 无针对 `commandAccessOf` / `authorization.ts` / `grant-store` 的单测（逻辑集中在插件安装 e2e 与手工验证）                                                                                    |
| 兼容性风险 | 技能目录 allowlist 放开需保持工作区越界拒绝（`workspace-files` 现有安全检查）；Ask Schema 变更影响 `shared/types.ts`、渲染层 `AssessmentRequest.tsx`、e2e `agent.ask`                        |

### 差异分析

1. 现状缺少本重构最核心四块（Skill 激活、AskHost、Authorization/Grant、Prompt 注入）的自动化基线，P1/P2 改动无法快速验证回归。
2. 仓库没有 unit 测试脚本，导致 `node:test` 文件存在却不在 `pnpm verify` 门禁内。
3. CI js job 处于 disabled，本地 `pnpm verify` 是唯一门禁。

### 决策结论

- 建立回归基线（P0 前置）：
  - 增加 `pnpm test:unit`（`node --experimental-strip-types --test "src/**/*.test.ts"` 形式），并纳入 `pnpm verify`。
  - 新增四组单测骨架：`SkillsManager` 可见性/过滤/提问建议抽取、`AskHost` 状态与并发、`commandAccessOf` 权限矩阵、`grant-store` 过期与签名失效。
  - 保留 `e2e/cases/agent-ask.ts` 与 `plugin-skills.ts` 作为契约回归。
- 兼容性承诺：现有插件清单字段（`skills`、`expose.agent`、`expose.maxGrant`）、`agent/skills` 命令参数（`setActive --names`、`setEnabled`）、`answerAsk` 参数、`AskAnswer` 五态结构在 P0–P2 内保持不变；如需变更走协议冻结记录修订并在文档记录影响范围。

### 验收标准

- `pnpm test:unit` 可运行且通过，覆盖上述四组骨架的初始用例。
- `pnpm verify` 包含单测且全绿。
- e2e `agent.ask`、`plugin.skills` 在 P0/P1 改动后仍通过。

---

## 协议冻结记录

> 以下条目为 P-1 冻结结论；后续 P0–P4 不随意改动，确需变更时记录原因与影响范围。

| 冻结项                       | 冻结内容                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Skill 生命周期与状态         | 复用 pi ResourceLoader + `SkillsManager`；运行时状态口径：Active = 插件技能在 `active` 且不在 `disabled`，Available = 已装载未激活，Disabled = `disabled`，Unavailable = 装载失败进诊断，Suspended 不引入；保留 `picked` 语义与 `applyActiveSkills` 唯一写入点                                                                                                                                                                                                    |
| Skill 与命令暴露             | `activeOwners` 是插件命令暴露门（`visible`/`allowed` 门禁），不是授权凭证；技能↔插件多对一归属、命令暴露按插件 owner 粒度；停用不中断已在执行的命令；系统命令与插件命令策略独立                                                                                                                                                                                                                                                                                   |
| Ask 请求/响应/取消/终态      | Host 终态 = `answered \| skipped \| delegated \| cancelled \| timeout`；`rejected` 只在 Tool Result（校验失败、闸门拒绝、Turn 限制、pending-conflict、ask-muted），不创建 Pending、不经 `settle`；`requestId`、`workspaceId`、`turnId`、解析后的 `skillId` 由 Runtime 可信注入；`about` 缺失或解析不到技能 fail-closed；`timeoutMs` ∈ [1000, 3_600_000]，缺省 600000，无“无超时”入口；取消链路 Turn → AbortSignal → AskHost `settle('cancelled')`，幂等先到先结算 |
| Turn 与 Workspace 交互限制   | 硬约束：同 Turn 最多 1 次 Ask（`AskTurnState.askCount`），同 Workspace 最多 1 张 Pending；Skip 计数按 `workspaceId + skillId`（无 skill 退化为 domain）；`delegated/cancelled/timeout` 不计数，`answered` 清零、`skipped` 递增，`ASK_SKIP_LIMIT = 2`；Turn 结束释放 Turn State，Workspace 关闭 `disposeWorkspace` 清理三类状态                                                                                                                                    |
| Authorization 判断顺序       | 可信 origin → 工作区归属 → 来源类型分叉 → 系统命令直通 → 插件 `deny` → 技能暴露门（`skill-inactive`）→ 常驻 grant → 免授权暴露 → 一次性 grant（仅 dispatch）→ `needs-grant`（授权卡批准后重试一次）；`commandAccessOf` 内部分解为纯函数不改变出口与顺序；`once` TTL 5 分钟、签名/版本失效规则不变                                                                                                                                                                 |
| Prompt 与 Skill 资源加载边界 | 不新增 Skill Loader；`skillsOverride` 为装载/过滤/归因/提问建议抽取的唯一入口；`askGuideBlocks()` 与 `filterAppendSystemPrompt` 保留至 P3，P3 前置条件为技能目录 allowlist 放开（含 references/examples 可读）与结构化 Skill Context；Prompt 不承担权限与状态判断                                                                                                                                                                                                 |

## 准入自检（对应实现文档 §14.4）

| 检查项        | 状态 | 说明                                                                     |
| ------------- | ---- | ------------------------------------------------------------------------ |
| Skill 现状    | 通过 | ARCH-001：复用边界明确，缺口（references 不可读）已定位                  |
| Skill 状态    | 通过 | ARCH-002：状态口径与映射已冻结                                           |
| Plugin 能力   | 通过 | ARCH-003：暴露三态与 owner 粒度语义冻结                                  |
| Authorization | 通过 | ARCH-004：判断顺序与矩阵冻结，订阅字段过滤列入 P2                        |
| Ask Contract  | 通过 | ARCH-005：Schema、`rejected` 归属、取消与终态协议冻结                    |
| Ask 生命周期  | 通过 | Turn/Workspace/Skip 三类状态分离与清理规则冻结                           |
| Prompt        | 通过 | 冲突已由 P3 修正（Core Tools + Interaction Tools、结构化 Skill Context） |
| 测试          | 通过 | 已补 `pnpm test:unit`（纳入 verify）、四组核心单测与 e2e 回归            |
| 工单          | 通过 | P0–P4 工单已按本记录拆分并完成（见下节）                                 |

结论：**全部通过。P0–P4 已按本冻结记录实施。**

## 实施进展（P0–P4）

| 阶段                      | 落地内容                                                                                                                                                                                                                                                                            | 状态 |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| P1 Ask Contract / Runtime | 五态 Host + Tool Result `rejected`；校验加固（`timeoutMs`、长度、选项唯一性、数组）；`about` 缺失与不可见技能 fail-closed；Turn 级限制（`AskTurnState`）、`AbortSignal`、Skip 按 `workspaceId + skillId`；`disposeWorkspace` / `disposeAll`；`PendingAsk` 带 `scope` / `turnId`     | 完成 |
| P0 Skill 基础             | 可选 frontmatter `version/tags/capabilities`；技能目录整目录只读放开（`references/examples` 可读，越界/符号链接仍拒）；`syncSkills` 时 `SkillsManager.disabled` 从 `SkillsState` 对齐                                                                                               | 完成 |
| P2 Plugin / Authorization | `evaluateSkillExposure` / `evaluateGrantRequirement` / `evaluateCommandAuthorization` 拆分（出口不变）；`evaluateWorkspaceScope` / `evaluateOriginPermission` 拆分；订阅白名单收紧（`agent/provider/*` 仅 `provider/<id>` 与 `/models`）；`ownerHasSkills` 计入 `runtimeSkillPaths` | 完成 |
| P3 Prompt / 渐进式加载    | 移除 `askGuideBlocks()` 与正则过滤，改结构化 `SkillPromptContext`；`SYSTEM_PROMPT` 重构（Environment / Tool Usage / Skill Usage / Authorization）；Ask 工具描述只留协议；技能目录单文件读取 1MB 上限；重载即失效（无陈旧缓存）                                                      | 完成 |
| P4 观测与门禁             | `AskMetrics` / `SkillMetrics`（计数、比例、平均等待/加载耗时、Prompt 上下文字符数）；`agent/runtimeMetrics` 只读快照 + `reset`（`agentExposed: false`）；单测扩至 89 项；e2e `agent.ask` 增补运行指标断言并通过 dev/Playwright 回归                                                 | 完成 |

### 仍未纳入本轮（冻结记录明确延后）

- `Suspended` Skill 状态、Skill `ask_policy` / `activation` frontmatter 字段、`capabilities` 到单命令的细粒度映射。
- Ask 文本型问题、`cancelAsk` IPC（取消走回合取消链路）、`requestId` 出现在对外结果层。
- 独立 Skill Registry（按冻结决策不做）。
- 运行指标仅内存 + 只读资源；未接入 `TitanReports` 上报、持久化或界面展示；未按 workspace 维度拆分。
- CI `ci.yml` 仍处于 disabled；e2e 目前依赖本地 dev 窗口或手动 Playwright 运行。
