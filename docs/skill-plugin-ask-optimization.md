# WorkStudio Skill / Plugin / Ask 统一管理优化方案

> **方案定位：架构重构设计稿**
>
> 核心目标：建立一套职责清晰、权限可控、渐进式加载、可观测、可扩展的 Skill 管理体系，同时将 Ask 从当前偏业务化的交互工具，优化为标准化的 Agent 信息收集机制。
>
> 本方案不以增加抽象层为目标，而是优先解决当前实现中的职责耦合、Prompt 重复、技能激活与命令权限边界、Ask 生命周期和策略管理等问题。

## 一、总体设计结论

建议将 WorkStudio 的 Agent 能力体系拆分为六个核心模块：

1. **Plugin Registry**：管理插件及其提供的命令、订阅、资源等能力。
2. **Skill Registry**：管理 Skill 定义、元数据、加载状态和生命周期。
3. **Skill Runtime**：负责 Skill 激活、上下文注入、渐进式加载和运行时状态。
4. **Agent Runtime**：负责工具编排、Skill 匹配、命令调用和执行上下文。
5. **Authorization**：负责命令权限、用户授权、工作区隔离和安全校验。
6. **Ask Runtime**：负责参数收集、交互协议、用户回答、取消和生命周期管理。

整体架构如下：

**Agent Orchestrator**

任务理解 · Skill 匹配 · 工具选择 · 执行编排

**Skill Runtime**

激活管理 · 渐进加载 · Prompt 注入 · Skill 上下文

**Ask Runtime**

提问策略 · 参数收集 · 交互状态 · 生命周期

**Plugin Registry**

命令定义 · 能力注册 · 资源订阅 · 插件元数据

**Authorization**

权限判断 · Grant · 作用域 · 安全门禁

**Agent Tool Execution**

命令分发 · Ask 执行 · 插件能力调用 · 结果回传

**Host / IPC / UI**

主进程 · 工作区 · 插件视图 · Ask 卡片 · 用户授权

这里最重要的是三个原则：

- **Skill 决定 Agent 应该使用什么能力，不直接授予权限。**
- **Plugin 提供实际能力，不负责决定 Agent 何时使用。**
- **Ask 负责收集信息，不负责替代权限审批。**

这三个边界是整个重构的基础。

### 1.1 总体架构关系图

```mermaid
flowchart TD
  User["用户"]

  subgraph AgentLayer["Agent Orchestrator"]
    AO["Agent Orchestrator<br/>任务理解 · Skill 匹配 · 工具选择 · 执行编排"]
  end

  subgraph SkillLayer["Skill Layer"]
    SReg["Skill Registry"]
    SMatcher["Skill Matcher"]
    SRuntime["Skill Runtime"]
    SContext["Skill Context"]
    SPolicy["Skill Policy"]
  end

  subgraph AskLayer["Ask Layer"]
    APolicy["Ask Policy"]
    AContract["Ask Tool Contract"]
    ARuntime["Ask Runtime"]
    AHost["Ask Host"]
    AUI["Ask UI"]
  end

  subgraph PluginLayer["Plugin Layer"]
    PRegistry["Plugin Registry"]
    CmdDef["Command Definitions"]
    SubDef["Subscription Definitions"]
    PExec["Plugin Executors"]
  end

  subgraph AuthLayer["Authorization Layer"]
    SkillGate["Skill Exposure Gate"]
    GrantGate["Grant Gate"]
    ScopeCheck["Workspace Scope Check"]
    OriginCheck["Origin Check"]
  end

  User --> AUI
  User --> AO
  AO --> SMatcher
  SMatcher --> SReg
  AO --> SRuntime
  SRuntime --> SContext
  SRuntime --> SPolicy
  AO --> ARuntime
  APolicy --> ARuntime
  AContract --> ARuntime
  ARuntime --> AHost
  AHost --> AUI
  AUI --> AHost
  AHost --> AO
  AO --> PRegistry
  PRegistry --> CmdDef
  PRegistry --> SubDef
  AO --> CmdDef
  CmdDef --> PExec
  PExec --> SkillGate
  SkillGate --> GrantGate
  GrantGate --> ScopeCheck
  ScopeCheck --> OriginCheck
  OriginCheck --> PExec
```

### 1.2 架构边界说明

| 交互关系               | 允许的职责                           |
| ---------------------- | ------------------------------------ |
| Agent → Skill Runtime  | 匹配、激活、获取 Skill Context       |
| Skill → Plugin         | 引用和指导使用 Plugin 能力           |
| Skill → Ask            | 提供提问条件、参数要求和默认值       |
| Agent → Ask            | 发起结构化信息收集                   |
| Agent → Plugin         | 选择并调用命令                       |
| Plugin → Authorization | 请求权限判断                         |
| Authorization → Plugin | 返回允许、拒绝或需要 Grant           |
| Ask → Agent            | 返回回答、跳过、委托、取消或超时结果 |

这里要注意：Skill 不直接调用 Plugin Executor，也不直接调用 Ask Host。实际调用由 Agent Runtime 编排。

## 二、Skill 管理体系优化

### 2.1 重新定义 Skill 的职责

Skill 不应该只是一个包含 `SKILL.md` 的目录。

它应该是一个具有明确元数据、业务知识、执行指导和生命周期的 Agent 能力单元。

建议将 Skill 定义为：

> Skill = 领域知识 + 任务策略 + 能力引用 + 参数规范 + 执行指导。

一个 Skill 不应该直接拥有命令执行权限，也不应该自己管理 Plugin 的生命周期。

例如：

一个 Excel 分析 Skill 可以指导 Agent：

- 如何判断用户的数据分析需求。
- 应该使用哪些 Excel 命令。
- 哪些参数需要询问用户。
- 哪些参数可以使用默认值。
- 如何验证分析结果。
- 如何处理失败和异常。

但 Excel Skill 不应该自己实现 Excel 文件解析、导出或数据计算。

这些应该由 Plugin 提供。

### 2.2 Skill 目录结构

建议采用渐进式加载结构：

```plaintext
skills/
├── excel-analysis/
│   ├── SKILL.md
│   ├── references/
│   │   ├── analysis-patterns.md
│   │   ├── formula-guide.md
│   │   └── chart-guide.md
│   ├── examples/
│   │   └── analysis-example.md
│   └── scripts/
│       └── validate-result.js
│
├── pptx-creation/
│   ├── SKILL.md
│   ├── references/
│   │   ├── layout-rules.md
│   │   └── design-guidelines.md
│   └── examples/
│
└── pdf-analysis/
    ├── SKILL.md
    └── references/
```

其中：

| 文件       | 职责                                   | 加载时机 |
| ---------- | -------------------------------------- | -------- |
| SKILL.md   | 技能描述、适用场景、工作流程、关键规则 | 激活后   |
| references | 详细领域知识                           | 按需读取 |
| examples   | 示例和参考输出                         | 按需读取 |
| scripts    | 可执行辅助程序（如宿主支持）           | 显式调用 |

不建议把所有领域知识全部写进 `SKILL.md`。

否则 Skill 数量增加后，Prompt 会持续膨胀，Agent 的注意力也会被大量不相关知识占用。

### 2.3 Skill 元数据规范

建议在 `SKILL.md` 中使用标准 Frontmatter。

例如：

```yaml
---
name: excel-analysis
description: >
  Excel 数据分析、数据清洗、统计汇总、
  图表生成和分析报告制作。

version: 1.0.0

metadata:
  category: data-analysis
  tags:
    - excel
    - spreadsheet
    - analytics

  activation:
    mode: explicit-or-agent
    priority: normal

  capabilities:
    - excel.read
    - excel.analyze
    - excel.chart
    - excel.export

  ask_policy:
    enabled: true
    max_questions: 3
    default_strategy: use-default
---
```

需要注意：

- `name` 是 Skill 的稳定标识。
- `description` 用于匹配，不承担完整的领域知识描述。
- `capabilities` 只是能力引用，不代表授权。
- `activation` 控制激活策略。
- `ask_policy` 声明 Skill 是否支持参数收集，不应该成为绕过 Runtime 校验的配置。

建议不要把所有 Ask 规则都塞进 Frontmatter。Frontmatter 只放可机器读取的策略元数据，具体问题和默认值仍然可以放在 Skill 正文中。

### 2.4 Skill 生命周期

建议统一 Skill 状态：

1. **Discovered**

   发现 Skill 元数据，尚未加载正文。

2. **Available**

   Skill 可以被 Agent 匹配，但未激活。

3. **Active**

   Skill 已激活，正文及必要策略进入当前会话上下文。

4. **Suspended**

   临时停用，不再进入 Agent 的有效能力上下文。

5. **Disabled**

   用户明确禁用，不参与自动匹配和激活。

6. **Unavailable**

   依赖缺失、文件无效、版本不兼容或加载失败。

这里需要区分两个概念：

- `Available`：Agent 可以考虑使用它。
- `Active`：Agent 当前可以依据它的知识和策略工作。

不建议将发现、加载、激活和权限全部压缩成一个 `enabled` 布尔值。

### 2.5 Skill 匹配机制

不建议完全依赖 Agent 自己判断 Skill。

也不建议将所有 Skill 直接加载到系统 Prompt 里。

推荐采用两阶段匹配：

**第一阶段：候选 Skill 召回**

使用 Skill 的 `name`、`description`、`tags` 和任务文本进行候选匹配。

```plaintext
用户任务
   ↓
Skill Matcher
   ↓
候选 Skill 列表
   ↓
Agent 判断任务适配性
```

**第二阶段：Skill 激活**

Agent 根据任务选择 Skill，Runtime 检查：

- Skill 是否存在。
- Skill 是否允许激活。
- Skill 是否被用户禁用。
- 是否存在依赖缺失。
- 当前会话是否允许使用。

通过后再加载 Skill 正文。

这里建议采用混合策略：

| 场景               | 推荐方式                 |
| ------------------ | ------------------------ |
| 用户明确指定 Skill | 直接匹配并检查激活条件   |
| 任务意图明确       | Matcher 推荐，Agent 决策 |
| 多个 Skill 适配    | Agent 综合任务选择       |
| 任务不明确         | 先澄清，不盲目激活       |
| Skill 被禁用       | 不允许自动激活           |
| Skill 不可用       | 提供原因，不伪装成已激活 |

**核心判断：匹配是推荐，激活是 Runtime 状态变更。**

不能因为模型在 Prompt 中说自己正在使用某个 Skill，就认定 Skill 已经激活。

### 2.6 渐进式加载机制

建议采用三级加载。

**L0：Metadata**

默认加载

name、description、tags、版本、激活状态、能力引用。

目标：让 Agent 知道有哪些 Skill 可以使用。

**L1：Skill Instructions**

激活加载

SKILL.md 的主要工作流、关键规则、参数要求、异常处理。

目标：让 Agent 知道如何完成任务。

**L2：References / Examples**

按需加载

详细规则、示例、领域知识和辅助资料。

目标：只在实际需要时增加上下文。

需要特别注意当前 WorkStudio 的实际机制：

如果现有 Pi ResourceLoader 已经提供 Skill 发现和正文加载能力，建议保留，不要为了渐进式加载重新造一套完整的 Skill Loader。

优先做的是：

1. Metadata 进入 Skill Registry。
2. Active Skill 的正文通过现有 ResourceLoader 加载。
3. references 通过现有 `read` 能力访问。
4. Runtime 提供受控的 Skill Resource Provider。
5. 对激活 Skill 的缓存、失效和版本变化进行管理。

#### 一个需要修正的地方

当前通过 `askGuideBlocks()` 将激活 Skill 的提问建议集中注入 Prompt，这种方式不建议继续作为长期设计。

原因是：

- Ask 规则重复注入。
- Skill 数量增加后 Prompt 持续膨胀。
- Skill 的提问策略与全局 Ask 机制耦合。
- Skill 更新后可能出现 Prompt 缓存与正文不一致。

建议改成：

**Ask 策略属于 Skill Resource，而不是全局 Prompt 的一部分。**

Agent 激活 Skill 时，只需要知道该 Skill 的 Ask 策略入口和必要摘要；具体问题、默认值和提问条件按任务需要加载。

### 2.7 Skill 生命周期流程图

Skill 的生命周期需要区分发现、匹配、激活、加载、使用和停用。

```mermaid
flowchart TD
  Start["启动 / 扫描 Skill 资源"] --> Disc["Skill Registry 发现"]
  Disc --> Meta["解析 Metadata"]
  Meta --> MetaOk{"Metadata 是否有效？"}
  MetaOk -->|否| Unavail["标记 Unavailable"]
  MetaOk -->|是| Avail["Available"]
  Avail --> Task["接收用户任务"]
  Task --> Match["Skill Matcher 召回候选"]
  Match --> HasSkill{"是否存在适配 Skill？"}
  HasSkill -->|否| Generic["使用通用 Agent 能力"]
  HasSkill -->|是| Pick["Agent 选择 Skill"]
  Pick --> Activate["Skill Runtime 激活"]
  Activate --> Allowed{"是否允许激活？"}
  Allowed -->|否| Deny["拒绝激活 / 返回原因"]
  Allowed -->|是| Active["Active"]
  Active --> Load["加载 SKILL.md"]
  Load --> Ctx["构建 Skill Context"]
  Ctx --> Work["Agent 执行任务"]
  Work --> More{"是否需要更多资源？"}
  More -->|是| Lazy["按需加载 references / examples"]
  Lazy --> Work
  More -->|否| Done["任务完成"]
  Done --> Keep{"是否保持激活？"}
  Keep -->|是| Active
  Keep -->|否| Deactivate["Deactivate"]
```

关键设计约束：

1. Skill Discovery 不等于 Skill Activation。
2. Skill Activation 不等于 Skill 正文的所有资源都必须加载。
3. Skill 的激活状态由 Runtime 管理，不由模型自行声明。
4. Skill 停用后，必须同步更新当前会话的有效能力上下文。
5. references 和 examples 应按需加载，而不是激活时全部加载。

### 2.8 Skill 渐进式加载流程图

这张图专门解释 L0、L1、L2 的加载边界。

```mermaid
flowchart TD
  Disc["Skill Discovery"] --> L0["L0 Metadata 进入 Available Skill 列表"]
  L0 --> Match["Agent 任务匹配"]
  Match --> NeedAct{"是否需要激活？"}
  NeedAct -->|否| Stay["保持 Available"]
  NeedAct -->|是| Activate["Skill Runtime Activate"]
  Activate --> L1["L1 加载 SKILL.md"]
  L1 --> Parse["解析任务指导和执行策略"]
  Parse --> Ctx["构建 Skill Context"]
  Ctx --> Work["Agent 执行任务"]
  Work --> NeedRef{"是否需要领域参考资料？"}
  NeedRef -->|否| Work
  NeedRef -->|是| L2["Resource Provider 读取指定 Reference"]
  L2 --> Work
```

| 加载层级 | 加载内容              | 主要目的     |
| -------- | --------------------- | ------------ |
| L0       | Metadata              | 发现和匹配   |
| L1       | SKILL.md              | 任务指导     |
| L2       | References / Examples | 补充领域知识 |

建议额外设置资源加载约束：

- 限制单次资源读取大小。
- 限制单个 Skill 的资源读取范围。
- 防止 `../` 路径穿越。
- 缓存资源时关联 Skill 版本。
- Skill 更新时失效对应缓存。

## 三、Plugin 与 Skill 的关系优化

这是当前架构最需要固定的部分。

### 3.1 三个对象必须彻底分离

| 对象          | 负责什么                         | 不负责什么                     |
| ------------- | -------------------------------- | ------------------------------ |
| Plugin        | 提供命令、订阅、资源和执行实现   | 不决定 Agent 是否应该使用      |
| Skill         | 提供业务知识、任务策略和能力选择 | 不授予命令权限                 |
| Authorization | 决定当前调用是否有权限执行       | 不决定业务任务应该选择哪个命令 |

建议采用以下关系：

**Skill Activation**

控制 Agent 的能力发现面和业务指导上下文。

**Plugin Registry**

提供具体的命令定义、参数 Schema 和执行入口。

**Authorization**

检查用户授权、调用来源、工作区和命令访问状态。

**Command Dispatch**

执行命令，并将结果返回 Agent。

### 3.2 关于 activeOwners 的处理

当前实现通过：

```typescript
commandAccessOf(entry, {
  activeOwners: origin.skills ?? [],
  grants,
  workspaceId,
  input,
  mode: 'dispatch',
});
```

让 Skill 激活状态影响 Plugin 命令的访问。

这个设计可以保留，但必须明确它的语义。

建议将其定义为：

> Active Skill 是 Plugin 命令进入 Agent 可调用面的一道暴露门禁，而不是命令的最终授权凭证。

因此需要两阶段判断：

**第一阶段：Skill Gate**

```typescript
if (entry.source === 'plugin') {
  if (!isCommandExposedByActiveSkill(entry, origin.skills)) {
    return {
      allowed: false,
      reason: 'skill-inactive',
    };
  }
}
```

**第二阶段：Authorization Gate**

```typescript
const access = evaluateCommandAuthorization({
  command: entry,
  grants,
  workspaceId,
  input,
});

if (!access.allowed) {
  return access;
}
```

两阶段必须独立。

例如：

| Skill 状态   | Grant 状态 | 结果           |
| ------------ | ---------- | -------------- |
| 未激活       | 已授权     | 不暴露给 Agent |
| 已激活       | 未授权     | 需要用户授权   |
| 已激活       | 已授权     | 可以执行       |
| 已激活       | 已拒绝     | 拒绝执行       |
| Skill 不存在 | 已授权     | 不允许通过     |

这里还有一个非常重要的安全要求：

`origin.skills` 必须由可信的主进程会话状态生成，不能由模型在 Tool Input 中传入，也不能通过 Plugin 自己声明来获得。

### 3.3 命令能力声明

建议 Plugin 命令增加明确的能力元数据。

```typescript
interface PluginCommandDefinition {
  id: string;

  pluginId: string;

  name: string;

  description: string;

  inputSchema: unknown;

  access: {
    exposure: 'skill-required' | 'always';
    grant: 'none' | 'read' | 'write' | 'sensitive';
  };

  execution: {
    timeoutMs?: number;
    cancellable: boolean;
  };
}
```

其中：

- `exposure` 决定命令是否需要 Active Skill。
- `grant` 决定执行是否需要用户授权。
- `execution` 定义执行特征。

不要再让一个 `commandAccessOf()` 函数承担全部业务决策。

建议将其内部逻辑拆成可独立测试的纯函数：

```typescript
evaluateSkillExposure();
evaluateGrantRequirement();
evaluateWorkspaceScope();
evaluateOriginPermission();
evaluateCommandAuthorization();
```

最终仍由一个统一的 `commandAccessOf()` 组合返回结果。

这样不会破坏现有调用入口，同时能提高权限判断的可测试性。

### 3.4 Skill 激活与 Plugin 命令暴露关系图

这是整个系统中非常重要的一张图。

它解释为什么 Skill 激活可以控制命令是否对 Agent 可见，但不能代替授权。

```mermaid
flowchart TD
  Register["Plugin Registry 注册命令"] --> Def["Command Definition"]
  Def --> Registry["命令进入 Registry"]
  SReg["Skill Registry"] --> Cap["Skill 声明能力引用"]
  Cap --> SRuntime["Skill Runtime 激活"]
  SRuntime --> Trusted["Trusted Active Skill IDs"]
  Registry --> Exposure["Agent Command Exposure"]
  Trusted --> Exposure
  Exposure --> SkillGate{"Skill Exposure Gate"}
  SkillGate -->|未满足| Inactive["skill-inactive"]
  SkillGate -->|满足| GrantGate{"Grant Gate"}
  GrantGate -->|Missing| NeedsGrant["needs-grant"]
  GrantGate -->|Denied| Deny["拒绝执行"]
  GrantGate -->|Granted / Not Required| Scope{"Workspace / Origin 合法？"}
  Scope -->|否| Deny
  Scope -->|是| Dispatch["Command Dispatch"]
  Dispatch --> Exec["Plugin Executor"]
  Exec --> Result["返回结果给 Agent"]
```

这里必须区分两种不同的结果：

- `skill-inactive`：当前 Agent 没有通过 Skill 暴露门禁。
- `needs-grant`：命令已进入可调用面，但执行仍需要用户授权。

这两个状态不能混为一谈。

### 3.5 Plugin 命令执行时序图

以下是一次完整的命令执行过程。

```mermaid
sequenceDiagram
  participant Agent as Agent Runtime
  participant PR as Plugin Registry
  participant SR as Skill Runtime
  participant Auth as Authorization
  participant GS as Grant Store
  participant Exec as Plugin Executor

  Agent->>PR: 1. resolveCommand(commandId)
  PR-->>Agent: 2. Command Definition
  Agent->>SR: 3. 获取可信 Active Skill IDs
  SR-->>Agent: 4. Active Skill Context
  Agent->>Auth: 5. evaluate(command, origin, workspace)
  Auth->>Auth: 6. 检查 Skill Exposure Gate
  alt Skill 未激活
    Auth-->>Agent: 7. skill-inactive
    Auth-->>Agent: 8. 返回拒绝原因
  else Skill Gate 通过
    Auth->>GS: 9. 检查 Grant
    GS-->>Auth: 10. Grant 状态
    alt 需要用户授权
      Auth-->>Agent: 11. needs-grant
      Auth-->>Agent: 12. 返回授权要求
    else Grant 通过
      Auth->>Auth: 13. 检查 Workspace / Origin
      alt 安全检查失败
        Auth-->>Agent: 14. denied
        Auth-->>Agent: 15. 返回拒绝原因
      else 全部通过
        Auth-->>Agent: 16. allowed
        Agent->>Exec: 17. execute(input, context)
        Exec-->>Agent: 18. Command Result
        Agent-->>Agent: 19. 返回执行结果
      end
    end
  end
```

时序约束：

- 每次 Dispatch 都重新执行授权检查。
- 不允许只依赖 Agent 之前获取的命令列表。
- Grant 状态变化必须能及时影响后续调用。
- Skill 激活状态变化必须同步影响命令暴露。
- Plugin Executor 不应该自行绕过 Authorization。

## 四、Ask 系统的整体优化

Ask 是本次重构的另一个重点。

当前 AskHost 已经具备了一些正确的基础：

- 一工作区最多一张待答卡。
- 有超时机制。
- 支持 answered、skipped、delegated、cancelled、timeout。
- 使用统一 settle 处理结果。
- 具备跳过次数和静默机制。
- 有基本的题目数量和选项数量校验。

这些基础不建议推倒重来。

真正需要优化的是 Ask 的职责边界、策略表达、协议规范、生命周期和 Runtime 约束。

### 4.1 Ask 的定位

建议将 Ask 定义为：

> Ask 是 Agent 与用户之间的结构化信息收集协议，用于获取影响任务执行的必要信息。

它不应该成为：

- 通用聊天工具。
- Agent 的思考辅助工具。
- 每一步都需要用户确认的交互工具。
- 敏感操作授权工具。
- Skill 业务策略的承载容器。

尤其需要区分：

| 需求                     | 应使用什么机制               |
| ------------------------ | ---------------------------- |
| 用户缺少文件路径         | Ask                          |
| 用户没有指定输出格式     | Ask 或 Skill 默认值          |
| 需要用户选择图表类型     | Ask                          |
| 需要用户补充数据范围     | Ask                          |
| 删除文件需要用户授权     | Authorization / Confirmation |
| 用户需要查看执行结果     | Agent Response               |
| Agent 不知道下一步怎么做 | Skill / Agent 自主决策       |

**参数收集与操作授权必须是两条独立链路。**

### 4.2 Ask 分层架构

建议拆分为四层：

**Ask Policy**

Skill 定义什么时候问、问什么、默认值是什么。

**Ask Tool Contract**

定义标准输入、输出和工具调用协议。

**Ask Runtime**

执行参数校验、会话约束、取消和状态管理。

**Ask Host / UI**

展示提问卡片、接收用户回答、处理超时和交互事件。

每层的职责应该严格限制。

#### Ask Policy

由 Skill 提供。

例如：

```markdown
## 参数收集策略

在生成 PPT 之前，优先检查以下参数：

| 参数     | 是否必须 | 默认值           |
| -------- | -------- | ---------------- |
| 输出主题 | 否       | 根据内容自动确定 |
| 页面比例 | 否       | 16:9             |
| 目标页数 | 否       | 根据内容规划     |
| 风格     | 否       | 商务简洁         |

只有当缺失参数会显著影响最终结果时才提问。

如果用户跳过或委托，使用默认值并继续执行。
```

#### Ask Tool Contract

只定义工具本身的结构和语义。

不应该在 Tool Description 中重复整个 Skill 的业务提问策略。

#### Ask Runtime

负责硬性限制和状态管理。

不能把这些限制交给模型自行遵守。

#### Ask Host

只负责交互呈现和结果结算。

不应该负责判断某个业务问题是否应该被询问。

### 4.3 Ask Tool Schema 优化

建议统一为如下结构：

```typescript
interface AskRequest {
  requestId: string;

  scope: {
    workspaceId: string;
    turnId: string;
    skillId?: string;
    domain?: string;
  };

  questions: AskQuestion[];

  timeoutMs?: number;
}

interface AskQuestion {
  id: string;

  title: string;

  description?: string;

  required?: boolean;

  options: AskOption[];

  defaultValue?: string;
}

interface AskOption {
  value: string;

  label: string;

  description?: string;
}
```

这里增加了几个重要字段：

- `turnId`：解决当前 AskHost 无法约束一轮只能提问一次的问题。
- `skillId`：明确 Ask 策略归属。
- `requestId`：防止请求重复和结果错配。
- `defaultValue`：明确跳过时的处理策略。

对于 Ask 的问题结构，建议后续支持两类：

1. 选择型问题。
2. 文本型问题。

但第一阶段建议先保留现有选择型能力，不要在重构初期同时扩展过多 UI 交互类型。

### 4.4 Ask 的硬性校验

当前 `validateAskRequest()` 需要进一步加强。

建议增加以下约束：

| 校验项         | 建议规则                   |
| -------------- | -------------------------- |
| questions      | 1–4 个                     |
| question.id    | 非空、唯一、长度限制       |
| question.title | trim 后非空，长度限制      |
| options        | 必须为数组                 |
| options        | 2–6 个                     |
| option.value   | 非空、唯一                 |
| option.label   | trim 后非空                |
| timeoutMs      | 有限整数，处于允许范围     |
| defaultValue   | 必须属于该题 options       |
| requestId      | 唯一且不可复用             |
| turnId         | 必须与当前 Agent Turn 匹配 |
| scope          | 由 Runtime 可信注入        |

特别是 `timeoutMs`。

当前只判断 `timeoutMs > 0` 是否创建定时器，会导致负数、零值和 `NaN` 等情况产生不符合预期的行为。

建议：

- 默认 10 分钟。
- 允许的超时时间有明确上下限。
- 不允许通过负数或零值关闭超时。
- 如果确实需要无超时模式，应采用显式策略，并限制为可信调用方。

另外，`AskHost.open()` 应当先对输入进行规范化，避免外部调用方在打开之后修改原始对象引用。

### 4.5 Ask 生命周期

建议采用明确状态机（Host 只管理进入 Pending 后的交互，校验失败由 Tool 层返回 `rejected`，不创建请求）：

**Pending**

**Answered**

用户已回答

**Skipped**

用户跳过

**Delegated**

委托 Agent 决定

**Cancelled / Timeout**

取消或超时

所有 Host 终态都必须经过同一个幂等 settle 入口。

建议保留现有统一 `settle()` 机制。

但增加以下能力：

#### A. Turn 级限制

> 待 P-1 冻结：“一 Turn 最多一次 Ask”是产品硬约束还是 Agent 行为建议。若为行为建议，只需 Prompt 约束；本文按硬约束给出 Runtime 设计，最终以协议冻结记录为准。

当前 AskHost 只有 `workspaceId`，不能严格保证一轮最多一张卡。

例如：

```plaintext
Turn 1
  ask()
  用户回答
  pending 删除
  ask()
  再次打开卡片
```

这违反了 Prompt 中的 `one card per turn`，但 AskHost 本身并不会阻止。

建议 Runtime 增加：

```typescript
interface AskTurnState {
  turnId: string;
  askCount: number;
  askRequestId?: string;
}
```

规则：

```typescript
if (turnState.askCount >= 1) {
  return {
    status: 'rejected',
    reason: 'turn-ask-limit',
  };
}
```

同时保留工作区级单 pending 限制。

两者作用不同：

- Turn 限制：控制一轮最多发起几次。
- Workspace 限制：控制同一工作区同时存在几张待答卡。

#### B. AbortSignal 支持

Ask Tool 的取消和 AskHost 的取消必须统一。

建议：

```typescript
async function executeAsk(request: AskRequest, signal: AbortSignal) {
  return askHost.open(request, {
    signal,
  });
}
```

AskHost 内部：

```typescript
signal.addEventListener(
  'abort',
  () => {
    settle(requestId, 'cancelled', []);
  },
  { once: true },
);
```

需要确保：

- Agent Turn 取消时 Ask 自动取消。
- Workspace 关闭时 Ask 自动取消。
- 用户主动取消时 Tool Promise 正常结束。
- 超时和 Abort 同时发生时只结算一次。
- 终态后清除 Timer 和 Event Listener。

#### C. 统一跳过机制

当前连续跳过两次后静默的思路可以保留，但需要修正 Scope。

不建议只依赖：

```typescript
domain ?? skill;
```

因为两个 Skill 可能共享一个 Domain，从而相互影响静默状态。

建议使用明确的策略 Scope：

```typescript
interface AskScope {
  workspaceId: string;
  skillId: string;
  domain?: string;
}
```

默认以 `workspaceId + skillId` 为跳过计数单位。

如果业务明确希望同一 Domain 共享静默状态，可以通过显式策略配置实现。

同时需要定义：

- `answered`：清零。
- `skipped`：增加。
- `delegated`：不增加，视为用户授权 Agent 自主决策。
- `cancelled`：不增加。
- `timeout`：默认不增加。

这里建议保留现有 `ASK_SKIP_LIMIT = 2`，先通过测试明确语义，不要在重构中同时调整产品交互策略。

#### D. Workspace 生命周期清理

增加：

```typescript
disposeWorkspace(workspaceId: string)
```

负责清理：

- pending Ask。
- skip counters。
- turn state。
- Timer。
- 相关事件订阅。

避免 Workspace 关闭后状态残留。

### 4.6 Ask 的执行策略

建议将 Agent 使用 Ask 的决策标准收敛为：

```plaintext
用户任务
   ↓
检查 Skill 参数规范
   ↓
检查当前已有上下文
   ↓
检查参数是否缺失
   ↓
是否影响任务正确性？
   ├── 否：使用默认值
   └── 是：检查是否允许 Ask
              ├── 不允许：使用安全默认值或说明限制
              └── 允许：调用 Ask
```

这里有一个需要明确的原则：

**不是所有缺失参数都需要询问用户。**

例如用户说：

> 帮我做一份全年销售分析 PPT。

Agent 可以自行确定：

- 默认页面比例。
- 合理的章节结构。
- 适合的数据可视化方式。
- 常规商务风格。

但如果没有指定分析区域，而不同区域会导致完全不同的结论，就可能需要 Ask。

建议 Skill 使用三种参数策略：

| 策略        | 含义             |
| ----------- | ---------------- |
| required    | 缺失时必须补充   |
| defaultable | 缺失时使用默认值 |
| optional    | 缺失时忽略       |

Ask 只处理必要且允许询问的参数。

### 4.7 Ask 决策流程图

解释 Agent 什么时候应该提问。

```mermaid
flowchart TD
  Task["Agent 接收任务"] --> Load["加载 Active Skill Policy"]
  Load --> Extract["提取任务参数"]
  Extract --> Ctx["检查现有上下文"]
  Ctx --> Complete{"必要参数是否完整？"}
  Complete -->|是| Run["继续执行"]
  Complete -->|否| Strategy["检查 Skill 参数策略"]
  Strategy --> Defaultable{"参数是否允许默认处理？"}
  Defaultable -->|是| UseDefault["使用默认值"]
  UseDefault --> Run
  Defaultable -->|否| AskPolicy{"Ask Policy 允许询问吗？"}
  AskPolicy -->|否| Fallback["采用安全回退策略 / 说明限制"]
  AskPolicy -->|是| Build["构造 Ask Request"]
  Build --> Validate["Ask Runtime Schema 和 Scope 校验"]
  Validate --> Valid{"校验通过？"}
  Valid -->|否| RejectAsk["拒绝 Ask 请求"]
  Valid -->|是| Limits["检查 Turn / Workspace 限制"]
  Limits --> AllowAsk{"允许创建 Ask？"}
  AllowAsk -->|否| RejectLimit["返回限制原因"]
  AllowAsk -->|是| Show["Ask Host 展示卡片"]
```

这个流程体现了一个重要原则：

Agent 应先利用现有上下文和 Skill 默认值解决问题，只有必要时才调用 Ask。

### 4.8 Ask 完整交互时序图

```mermaid
sequenceDiagram
  participant User as 用户
  participant Agent as Agent
  participant SR as Skill Runtime
  participant AT as Ask Tool
  participant AR as Ask Runtime
  participant AH as Ask Host
  participant AUI as Ask UI

  Agent->>SR: 1. 获取 Active Skill Policy
  SR-->>Agent: 2. 参数规范 / 默认值 / 提问条件
  Agent->>Agent: 3. 检查已有上下文
  Agent->>Agent: 4. 判断是否需要询问
  Agent->>AT: 5. execute(AskRequest, AbortSignal)
  AT->>AR: 6. open(request, signal)
  AR->>AR: 7. 校验 Schema
  AR->>AR: 8. 校验 Skill Scope
  AR->>AR: 9. 检查 Turn 限制
  AR->>AR: 10. 检查 Workspace Pending
  alt 请求不合法
    AR-->>AT: 11. rejected
    AT-->>Agent: 12. 返回错误
  else 请求合法
    AR->>AH: 13. 创建 Pending Ask
    AH->>AUI: 14. 展示提问卡片
    AUI->>User: 15. 等待用户输入
    alt 用户回答
      User->>AUI: 16. 提交答案
      AUI->>AR: 17. answer(requestId, answers)
      AR->>AR: 18. settle(answered, answers)
    else 用户跳过
      AUI->>AR: 19. skip(requestId)
      AR->>AR: 20. settle(skipped, [])
    else 用户委托
      AUI->>AR: 21. delegate(requestId)
      AR->>AR: 22. settle(delegated, [])
    else 用户取消
      AUI->>AR: 23. cancel(requestId)
      AR->>AR: 24. settle(cancelled, [])
    else 超时
      AR->>AR: 25. settle(timeout, [])
    end
    AR-->>AT: 26. AskResult
    AT-->>Agent: 27. 返回结构化结果
    Agent->>Agent: 28. 根据 AskResult 继续任务
    Agent-->>User: 29. 返回任务结果
  end
```

注意：图中的各种终态是互斥的竞争结果。实际实现中必须保证只有一个终态能够成功结算。

### 4.9 Ask 状态机

AskHost 只管理实际进入 Pending 的交互生命周期；校验失败不创建请求，由 Ask Tool Result 层返回 `rejected`，不进入 Host 状态机。

```mermaid
stateDiagram-v2
  [*] --> Pending: validate success
  Pending --> Answered: user answer
  Pending --> Skipped: user skip
  Pending --> Delegated: user delegate
  Pending --> Cancelled: user cancel / AbortSignal / workspace disposed
  Pending --> Timeout: timer expired
  Answered --> [*]
  Skipped --> [*]
  Delegated --> [*]
  Cancelled --> [*]
  Timeout --> [*]
```

Ask Tool Result 在 Host 终态之外额外可能有 `rejected`，表示请求未进入 Pending（校验失败、Turn 限制、pending-conflict 等）。

| 层次                 | 状态集合                                                  |
| -------------------- | --------------------------------------------------------- |
| AskHost 交互生命周期 | Pending、Answered、Skipped、Delegated、Cancelled、Timeout |
| Ask Tool Result      | 上述终态 + `rejected`（请求未进入 Pending 的错误返回）    |

建议将 Host 终态的共同处理统一到 `settle()`（`rejected` 不经过 `settle()`）。

例如：

```typescript
settle(requestId, status, answers);
```

统一处理：

1. 检查请求是否仍然 Pending。
2. 更新终态。
3. 清理 Timer。
4. 移除 Abort Listener。
5. 清理 Pending Map。
6. 更新 Skip Counter。
7. 触发 UI 状态同步。
8. Resolve Tool Promise。

### 4.10 Ask 生命周期与 Turn 生命周期关系图

这是当前 AskHost 需要重点补充的设计。

因为当前 AskHost 主要管理 Workspace 级 Pending，没有 Turn 级次数约束。

```mermaid
flowchart TD
  Ws["Workspace Created"] --> Turn["Turn Created"]
  Turn --> Init["Initialize AskTurnState"]
  Init --> Work["Agent 执行"]
  Work --> CallAsk{"Agent 是否调用 Ask？"}
  CallAsk -->|否| Continue["继续执行"]
  CallAsk -->|是| CheckCount["检查 askCount"]
  CheckCount --> CountOk{"askCount 是否小于 1？"}
  CountOk -->|否| RejectTurn["拒绝重复 Ask"]
  CountOk -->|是| SetCount["askCount = 1"]
  SetCount --> CheckPending["检查 Workspace Pending"]
  CheckPending --> HasPending{"是否已有 Pending Ask？"}
  HasPending -->|是| RejectConflict["拒绝并返回 pending-conflict"]
  HasPending -->|否| CreateAsk["创建 Ask"]
  CreateAsk --> Wait["等待 Ask 终态"]
  Wait --> ClearPending["清理 Pending"]
  ClearPending --> TurnEnd{"Turn 是否结束？"}
  TurnEnd -->|否| Work
  TurnEnd -->|是| Release["释放 Turn Ask State"]
  Release --> Completed["Turn Completed"]
```

这里的关键是：

- askCount 在 Turn 级别维护。
- Pending 状态在 Workspace 级别维护。
- Skip Counter 在 Workspace + Skill Scope 级别维护。
- Turn 结束清理 Turn State。
- Workspace 关闭清理全部相关状态。

三种状态不能混用一个 Map 或一个计数器。

### 4.11 Ask 结果处理决策图

Agent 收到 AskResult 后，不能简单地把所有非 answered 状态当成同一类。

```mermaid
flowchart TD
  Result["Agent 收到 AskResult"] --> Status{"Result Status"}
  Status -->|answered| UseAnswer["校验并使用用户答案"]
  Status -->|skipped| UseDefault["使用 Skill 默认值"]
  Status -->|delegated| Decide["Agent 自主决策"]
  Status -->|cancelled| Cancel{"是否允许自动继续？"}
  Status -->|timeout| Timeout["执行超时回退策略"]
  Status -->|rejected| Err["处理 Ask 运行错误"]
  Cancel -->|是| Continue["继续任务"]
  Cancel -->|否| Explain["向用户说明无法继续"]
  Timeout --> Continue
  UseAnswer --> Continue
  UseDefault --> Continue
  Decide --> Continue
  Err --> Continue
```

建议明确以下语义：

| 状态      | Agent 行为         | 是否计入 Skip |
| --------- | ------------------ | ------------- |
| answered  | 使用用户答案       | 否，清零      |
| skipped   | 使用默认值         | 是            |
| delegated | 自主决策           | 否            |
| cancelled | 根据取消原因处理   | 否            |
| timeout   | 使用超时回退策略   | 否            |
| rejected  | 处理协议或运行错误 | 否            |

## 五、SYSTEM_PROMPT 与 Skill Prompt 优化

当前 SYSTEM_PROMPT 中，Ask 规则在多个位置重复出现。

另外还存在一个明显的工具数量冲突：

- Core Tools 章节列出六个工具。
- Asking 章节又介绍了 `ask`。
- 前面却写着 `Six tools, nothing else`。

这会让 Agent 对工具集合产生歧义。

建议重新划分 Prompt。

### 5.1 全局 Prompt

只保留四类内容：

1. Agent 角色和基本行为。
2. 工具调用通用规则。
3. Skill 使用原则。
4. 安全与权限边界。

建议删除全局 Prompt 中具体的 Skill 提问建议。

### 5.2 Skill Prompt

Skill 正文只负责：

- 业务场景。
- 任务工作流。
- 能力选择。
- 参数要求。
- 默认值。
- 异常处理。
- Ask 触发条件。

### 5.3 Ask Tool Description

只描述：

- 工具用途。
- 输入结构。
- 选项约束。
- 输出状态。
- 取消语义。

不应该包含：

- 某个 Skill 的业务提问规则。
- 全局 Skill 激活策略。
- 用户授权逻辑。
- 具体业务参数的默认值。

### 5.4 建议的 Prompt 结构

```plaintext
SYSTEM_PROMPT
│
├── Identity
│
├── Environment
│
├── Tool Usage
│   ├── Core Tools
│   └── Interaction Tools
│
├── Skill Usage
│   ├── Discovery
│   ├── Activation
│   └── Resource Loading
│
├── Authorization
│
├── Artifact Rules
│
└── Conduct
```

其中：

```plaintext
Core Tools:
- ls
- find
- read
- grep
- open
- bash

Interaction Tools:
- ask
```

工具数量和分类必须与实际注册工具完全一致。

另外，建议将 Skill Prompt 的过滤从正则解析转向结构化 Skill Context。

不要再通过：

```typescript
filterAppendSystemPrompt();
```

依赖 `## Skill:`、`###` 等 Markdown 标题去判断 Prompt 所属 Skill。

Markdown 是展示格式，不应该承担运行时权限和状态管理职责。

更好的方式是：

```typescript
interface SkillPromptContext {
  skillId: string;
  version: string;
  content: string;
}
```

由 Runtime 在构建 Prompt 时按 Skill ID 选择内容。

## 六、Skill 与 Ask 的协作机制

这是上面两套体系真正结合的地方。

建议将一次典型任务执行过程设计为：

```plaintext
用户提出任务
   ↓
Agent 分析任务
   ↓
Skill Matcher 召回候选 Skill
   ↓
Agent 选择 Skill
   ↓
Skill Runtime 激活 Skill
   ↓
加载 Skill Instructions
   ↓
检查任务参数
   ↓
使用上下文 / 默认值填充
   ↓
是否存在必要缺失参数？
   ├── 否
   │    ↓
   │  选择 Plugin 命令
   │    ↓
   │  Authorization
   │    ↓
   │  执行命令
   │
   └── 是
        ↓
      检查 Ask Policy
        ↓
      Ask Runtime 校验
        ↓
      Ask Host 展示交互卡片
        ↓
      用户回答 / 跳过 / 委托
        ↓
      Agent 处理结果
        ↓
      继续命令执行
```

这里需要特别强调：

Ask 的结果不应该直接成为命令执行权限。

例如：

用户在 Ask 中选择了“删除文件”。

这只是一个参数选择，不代表用户已经授权删除。

实际执行仍然需要经过 Authorization。

## 七、统一数据结构和模块接口

建议避免模块之间直接互相调用内部实现。

通过清晰的接口建立边界。

> 本章接口为目标架构的方向性示例，具体字段与是否新增独立模块（如 Skill Registry）以 P-1 协议冻结记录为准，不要求一次性全部实现。

### 7.1 Skill Registry

```typescript
interface SkillRegistry {
  discover(): Promise<SkillMetadata[]>;

  get(skillId: string): SkillMetadata | undefined;

  getResource(skillId: string, resourcePath: string): Promise<SkillResource>;

  list(): SkillMetadata[];
}
```

### 7.2 Skill Runtime

```typescript
interface SkillRuntime {
  activate(
    skillId: string,
    context: ActivationContext,
  ): Promise<ActivationResult>;

  deactivate(skillId: string, context: ActivationContext): Promise<void>;

  getActiveSkills(workspaceId: string): ActiveSkill[];

  buildContext(workspaceId: string): Promise<SkillContext>;
}
```

### 7.3 Plugin Registry

```typescript
interface PluginRegistry {
  listCommands(): PluginCommandDefinition[];

  getCommand(commandId: string): PluginCommandDefinition | undefined;

  resolveCommand(
    pluginId: string,
    commandName: string,
  ): PluginCommandDefinition | undefined;
}
```

### 7.4 Authorization

```typescript
interface AuthorizationService {
  evaluate(input: {
    command: PluginCommandDefinition;
    origin: TrustedCommandOrigin;
    workspaceId: string;
    input: unknown;
  }): AuthorizationResult;
}
```

### 7.5 Ask Runtime

```typescript
interface AskRuntime {
  open(
    request: AskRequest,
    options: {
      signal?: AbortSignal;
    },
  ): Promise<AskResult>;

  answer(requestId: string, answers: AskAnswer[]): void;

  skip(requestId: string): void;

  delegate(requestId: string): void;

  cancel(requestId: string): void;

  cancelWorkspace(workspaceId: string): void;

  disposeWorkspace(workspaceId: string): void;
}
```

以上是建议接口，不要求一次性全部实现。第一阶段优先把当前实现中的状态和职责分开。

## 八、安全与一致性设计

建议将以下内容纳入架构不变量，后续所有工单都以此为准。

| 编号 | 不变量                                            |
| ---- | ------------------------------------------------- |
| S-01 | Skill 激活不等于命令授权                          |
| S-02 | 模型不能自行伪造 Active Skill 身份                |
| S-03 | Plugin 命令必须在 Dispatch 处重新进行权限判断     |
| S-04 | Skill 只能引用能力，不能直接授予权限              |
| S-05 | Workspace 之间的 Skill、Ask 和 Grant 状态不能串用 |
| S-06 | 外部 Plugin View 不能调用未授权的宿主能力         |
| S-07 | Ask 参数必须经过 Runtime 校验                     |
| S-08 | Ask 不能代替敏感操作确认                          |
| S-09 | Ask 的所有终态必须幂等                            |
| S-10 | Agent Turn 结束必须清理对应 Ask 状态              |
| S-11 | Skill 资源只能在其授权资源范围内读取              |
| S-12 | Plugin 命令和订阅必须根据可信 origin 检查         |

尤其是插件 View 相关部分：

当前 `parsePluginUrl(target)?.id === pluginId` 的设计方向是合理的，但还需要结合 `parsePluginUrl` 和 `shell/views open` Handler 验证：

- URL Scheme 是否严格限制。
- 是否允许危险协议。
- 是否有跨插件访问。
- 是否可能通过 URL 参数访问本地文件。
- 是否存在 SSRF 或外部资源访问风险。

这些问题不能只通过 Plugin ID 相等判断解决。

另外，`agent/providers` 和 `agent/provider/*` 的订阅权限需要明确数据范围，不能因为是只读订阅就默认安全。涉及凭证、密钥、敏感配置的字段应独立过滤。

## 九、可观测性和调试能力

建议增加统一的 Skill / Ask 运行事件。

不建议记录用户的完整 Ask 内容或业务数据。

只记录结构化、最小化的运行指标。

### 9.1 Skill 事件

```typescript
type SkillEvent =
  | 'skill.discovered'
  | 'skill.activated'
  | 'skill.deactivated'
  | 'skill.activation_failed'
  | 'skill.resource_loaded'
  | 'skill.resource_load_failed';
```

建议记录：

- skillId
- version
- workspaceId 的非敏感内部标识
- event
- duration
- failureCode

### 9.2 Ask 事件

```typescript
type AskEvent =
  | 'ask.created'
  | 'ask.opened'
  | 'ask.answered'
  | 'ask.skipped'
  | 'ask.delegated'
  | 'ask.cancelled'
  | 'ask.timeout'
  | 'ask.rejected';
```

建议统计：

| 指标                   | 目的                    |
| ---------------------- | ----------------------- |
| Ask 调用次数           | 判断 Agent 是否过度提问 |
| Ask 回答率             | 判断提问是否有效        |
| Ask 跳过率             | 判断提问是否必要        |
| Ask 委托率             | 判断默认策略是否足够    |
| Ask 超时率             | 判断交互体验            |
| 每个 Skill 的 Ask 次数 | 识别提问过多的 Skill    |
| Ask 平均等待时间       | 评估交互效率            |

这些数据能帮助后续优化 Skill，而不是仅凭 Prompt 调整。

## 十、测试体系

建议将测试分为五个层级。

### 10.1 Skill Registry 测试

- Skill 元数据解析。
- 重复 Skill ID。
- 版本兼容性。
- 资源路径越权。
- Skill 文件缺失。
- Skill 资源按需加载。
- Skill 更新后的缓存失效。

### 10.2 Skill Runtime 测试

- 激活和停用。
- 用户禁用优先级。
- Agent 自动激活。
- 不存在的 Skill 激活。
- 跨 Workspace 隔离。
- Active Skill Prompt 注入。
- Skill 版本变化后的上下文刷新。

### 10.3 Authorization 测试

重点覆盖：

| Skill    | Grant   | 预期        |
| -------- | ------- | ----------- |
| Inactive | Granted | Denied      |
| Active   | Missing | Needs Grant |
| Active   | Granted | Allowed     |
| Active   | Denied  | Denied      |
| Unknown  | Granted | Denied      |

此外：

- Tool origin 的 Skill 身份伪造。
- Plugin View 跨插件命令调用。
- Workspace 越权。
- Subscription 越权。
- Grant 过期和撤销。

### 10.4 Ask Host 测试

重点增加：

- 一 Workspace 同时只能有一个 Pending。
- 一 Turn 最多一次 Ask。
- 重复 Request ID。
- 超时与回答竞争。
- 超时与取消竞争。
- AbortSignal 取消。
- Workspace 关闭清理。
- 回答中的未知 questionId。
- 回答中的非法 option value。
- 请求对象被外部修改。
- 跳过计数和静默策略。
- Turn 重置和 Workspace 重置边界。

### 10.5 Agent 集成测试

重点验证真实任务链路：

1. 用户任务能够匹配正确 Skill。
2. Skill 激活后加载正确知识。
3. Skill 能够指导 Agent 选择 Plugin 命令。
4. 没有激活 Skill 时不能调用需要 Skill Gate 的命令。
5. 没有 Grant 时不能执行受保护命令。
6. 参数缺失时 Ask 正确触发。
7. 用户跳过时使用 Skill 默认值。
8. 用户委托时 Agent 自主决策。
9. 用户取消 Turn 时 Ask 自动取消。
10. Ask 结束后能够继续执行原任务。

## 十一、完整任务端到端流程图

前面的图都是单模块流程，这张图把 Skill、Ask、Plugin、Authorization 串起来。

这是整个 WorkStudio Agent 任务执行的核心流程图。

```mermaid
flowchart TD
  Task["用户提出任务"] --> Orches["Agent Orchestrator"]
  Orches --> Understand["Task Understanding"]
  Understand --> Matcher["Skill Matcher"]
  Matcher --> HasMatch{"是否有匹配 Skill？"}
  HasMatch -->|否| Generic["使用通用能力"]
  HasMatch -->|是| Activate["Skill Runtime Activate"]
  Activate --> Load["加载 Skill Instructions"]
  Generic --> Load
  Load --> Ctx["构建 Skill Context"]
  Ctx --> Extract["提取任务参数"]
  Extract --> ParamsOk{"必要参数是否完整？"}
  ParamsOk -->|是| PickCmd["选择 Plugin Command"]
  ParamsOk -->|否| AskPolicy{"检查 Ask Policy：是否允许 Ask？"}
  AskPolicy -->|否| FillDefault["补全参数 / 使用默认值"]
  AskPolicy -->|是| AskRuntime["Ask Runtime"]
  AskRuntime --> AskHost["Ask Host / UI"]
  AskHost --> UserChoice["用户回答或选择其他终态"]
  UserChoice --> HandleResult["Agent 处理 AskResult"]
  HandleResult --> FillDefault
  FillDefault --> PickCmd
  PickCmd --> Resolve["Plugin Registry Resolve"]
  Resolve --> SkillGate{"Skill Gate 通过？"}
  SkillGate -->|否| Inactive["skill-inactive"]
  SkillGate -->|是| GrantGate{"Grant Gate 授权通过？"}
  GrantGate -->|否| GrantAction["请求用户授权或拒绝"]
  GrantGate -->|是| ScopeCheck{"Workspace / Origin 安全检查通过？"}
  ScopeCheck -->|否| Deny["拒绝执行"]
  ScopeCheck -->|是| Exec["Plugin Executor"]
  Exec --> Result["获取命令结果"]
  Result --> Done{"任务是否完成？"}
  Done -->|否| Plan["Agent 继续规划"]
  Plan --> PickCmd
  Done -->|是| Final["生成最终结果"]
  Final --> Reply["返回用户"]
```

这张图可以作为整个架构的核心验收依据。

需要强调：图中 Ask 只是参数收集分支，Plugin 命令无论是否经过 Ask，都必须通过 Authorization。

## 十二、Skill / Plugin / Ask / Authorization 关系矩阵

最后补充一张关系矩阵，防止后续实现时再次发生职责混淆。

| 能力 / 职责    | Skill    | Plugin   | Ask      | Authorization |
| -------------- | -------- | -------- | -------- | ------------- |
| 业务知识       | 负责     |          |          |               |
| 任务工作流     | 负责     |          |          |               |
| 命令定义       |          | 负责     |          |               |
| 命令执行       |          | 负责     |          |               |
| 参数收集策略   | 负责     |          |          |               |
| 参数交互       |          |          | 负责     |               |
| Ask 生命周期   |          |          | 负责     |               |
| 能力暴露策略   | 参与     | 声明     |          | 校验          |
| 用户授权       |          |          |          | 负责          |
| Workspace 隔离 |          |          |          | 负责          |
| 执行取消       | 执行配合 |          | 交互配合 |               |
| 运行观测       | 提供事件 | 提供事件 | 提供事件 | 提供事件      |

## 十三、建议纳入架构冻结的关键规则

为了避免图示和代码实现产生偏差，建议将以下规则作为最终架构不变量：

| 编号    | 规则                                                          |
| ------- | ------------------------------------------------------------- |
| ARCH-01 | Skill Registry 负责发现和管理 Skill，不负责执行 Plugin 命令。 |
| ARCH-02 | Skill Runtime 是 Skill 激活状态的唯一可信管理入口。           |
| ARCH-03 | Skill Metadata 与 Skill Instructions 分离加载。               |
| ARCH-04 | Skill references 必须支持按需加载。                           |
| ARCH-05 | Plugin Registry 是命令定义的权威来源。                        |
| ARCH-06 | Skill Activation 只控制命令暴露，不授予执行权限。             |
| ARCH-07 | Authorization 在 Dispatch 阶段重新检查权限。                  |
| ARCH-08 | Ask Policy 由 Skill 提供，Ask Runtime 负责强制执行协议。      |
| ARCH-09 | Ask Host 负责交互生命周期，不负责业务提问决策。               |
| ARCH-10 | Ask 的所有终态统一通过幂等结算入口。                          |
| ARCH-11 | Ask 必须同时遵守 Turn 级和 Workspace 级限制。                 |
| ARCH-12 | Ask 不能替代敏感操作的授权确认。                              |
| ARCH-13 | Workspace、Turn、Skill 三种 Scope 必须独立管理。              |
| ARCH-14 | Prompt 只描述 Agent 行为，不承担权限控制。                    |
| ARCH-15 | 所有模块之间的身份和权限信息必须由可信 Runtime 注入。         |

## 十四、评审结论与实施前置阶段（P-1）

> 结论：当前方案可以作为架构重构的设计基线，但还不建议直接进入全面编码阶段。
>
> 它已经解决了主要的架构方向和职责划分问题，也有流程图、时序图和状态机，但还没有达到可以直接拆分工单、让 Agent 连续自主实施且不需要二次架构决策的程度。

### 14.1 成熟度评估

| 维度     | 评定     | 依据                                                     |
| -------- | -------- | -------------------------------------------------------- |
| 架构方向 | 基本成熟 | Skill、Plugin、Ask、Authorization 的职责边界已经明确     |
| 技术协议 | 需要冻结 | 部分接口和状态定义仍是建议性设计，尚未与现有代码完全对齐 |
| 实施工单 | 需要细化 | 缺少精确的改造范围、依赖关系、兼容策略和验收条件         |
| 全面编码 | 暂不建议 | 直接执行可能导致重复造轮子、接口不兼容和不必要的架构扩张 |

### 14.2 尚需解决的 7 个问题

#### 1. Skill Registry 是否需要独立实现，需要先确认

方案中定义了：

```typescript
interface SkillRegistry {
  discover(): Promise<SkillMetadata[]>;
  get(skillId: string): SkillMetadata | undefined;
  getResource(...): Promise<SkillResource>;
}
```

但当前 WorkStudio 已经使用 Pi ResourceLoader 管理 Skill 资源。不能仅凭架构图就确定要新增一个完整 Registry。

建议先明确：

- Pi ResourceLoader 目前负责哪些能力？
- Skill 元数据是否已经有统一来源？
- 当前激活状态存在哪里？
- 是否已经具备资源读取和缓存能力？

**建议：优先在现有 ResourceLoader 上增加管理能力，而不是直接重写加载体系。**

#### 2. Skill 激活与 Plugin 命令暴露关系还需要确定细节

当前 `activeOwners` 已经参与命令访问判断。总体方向可以保留，但还需要确定：

- 一个 Skill 能否引用多个 Plugin？
- 一个 Plugin 能否被多个 Skill 引用？
- 同一个命令被多个 Skill 引用时，激活其中一个是否足够？
- Skill 停用后，正在执行的命令是否允许继续？
- 系统命令和 Plugin 命令是否使用完全不同的授权策略？

尤其是最后两点，不能仅依靠当前的 `skill-inactive` 和 `needs-grant` 两种拒绝原因推导完整权限模型。

#### 3. Ask 的 Turn 限制需要确认产品语义

方案提出一 Turn 最多一次 Ask。但需要明确这是产品硬约束，还是 Agent 的行为建议。两者差别很大：

- 如果是行为建议，Prompt 约束即可。
- 如果是硬约束，就必须在 Runtime 中引入 Turn State。

另外，当前 AskHost 的终态不包含 `rejected`，而方案中的 AskResult 又增加了这个状态。建议将两者分开：

- AskHost 状态：只管理实际交互生命周期。
- Ask Tool Result：可以额外返回 `rejected`，表示请求没有进入 Pending。

不要为了增加错误返回状态而污染 Host 的交互状态机。

#### 4. Ask Policy 的结构还不够完整

目前只定义了：

```yaml
ask_policy:
  enabled: true
  max_questions: 3
  default_strategy: use-default
```

但还没有定义完整的参数策略模型。建议进一步统一：

```typescript
interface SkillParameterPolicy {
  id: string;

  required: boolean;

  collection: 'ask' | 'default' | 'optional';

  defaultValue?: unknown;

  askWhen?: string;
}
```

这只是方向示例，具体字段应根据现有 Skill 机制决定。关键是让 Skill 的参数收集规则能够被 Agent 理解，也能够被 Runtime 验证，而不是完全依赖 Markdown 文字。

#### 5. Ask 的取消机制还需要统一

需要明确：

```plaintext
Agent Turn Cancel
       ↓
Tool AbortSignal
       ↓
Ask Runtime
       ↓
Ask Host
       ↓
UI Pending Card
```

当前方案提出了 AbortSignal，但还没有明确：

- 用户关闭工作区时如何取消？
- Tool 超时与 Ask 超时如何区分？
- Agent 重试时是否允许复用 requestId？
- UI 已经提交答案，但 Tool 同时被取消，谁先结算？
- 主进程重启后 Pending Ask 如何处理？

这些问题应该在 ASK-003 实施前确定。

#### 6. Prompt 改造需要与 Skill 加载机制同步

当前方案建议移除 `askGuideBlocks()` 和正则式 Prompt 过滤。方向没问题，但不能直接删除。必须先确认：

1. Skill 正文是否可以被 Agent 可靠读取？
2. Skill 是否可能存放在工作区之外？
3. references 是否已经通过 `read` 工具开放？
4. Skill 激活与 Prompt 更新是否有统一生命周期？
5. 现有 Pi ResourceLoader 是否会自动将 Skill 内容注入 Prompt？

如果没有解决这些问题，贸然移除旧机制可能造成 Skill 提问策略丢失，或者 Agent 无法读取技能正文。

#### 7. 需要建立兼容性和回归基线

这次不是从零开发，而是在已有系统上重构。必须保护现有能力：

- 现有 Skill 加载方式。
- 插件命令注册和执行。
- Grant 授权流程。
- 插件视图能力。
- Workspace 隔离。
- Ask UI 交互。
- Ask 超时、跳过和委托。
- 已有 Agent 工具调用行为。

否则容易出现架构设计正确，但原有功能退化的问题。

### 14.3 P-1：现有实现核查与目标架构对齐

建议在原有 P0 前增加一个前置阶段。

目标不是再做一轮泛泛的设计，而是把现有代码和目标架构逐项对齐，确定哪些保留、哪些扩展、哪些替换。

执行时遵循三个原则：

1. 先检查真实代码和已有测试，不根据设计文档推断实现。
2. 优先复用现有 ResourceLoader、AskHost、Authorization 和 Session 机制。
3. 每个 ARCH 工单必须产出四要素：现状证据、差异分析、决策结论、验收标准。

| 工单     | 核查内容                             | 输出                 |
| -------- | ------------------------------------ | -------------------- |
| ARCH-001 | Skill ResourceLoader 与现有加载机制  | Skill 现状与目标映射 |
| ARCH-002 | Skill Activation 和 Session 生命周期 | 激活状态管理设计     |
| ARCH-003 | Plugin Registry 与命令注册           | 命令暴露及执行边界   |
| ARCH-004 | Authorization 和 Grant               | 权限判断完整矩阵     |
| ARCH-005 | Ask Tool / AskHost / IPC             | Ask 生命周期与调用链 |
| ARCH-006 | Prompt 构建和 Skill 注入             | Prompt 改造方案      |
| ARCH-007 | 现有测试与兼容性                     | 回归测试基线         |

每项都必须以代码和测试为依据，不能只根据注释或设计文档推断。

P-1 不能停留在代码盘点。每个 ARCH 工单必须回答：现有机制是否满足目标、哪些地方需要修改、哪些应当保留、是否存在需要兼容的旧协议、用什么测试证明修改正确。

#### 协议冻结记录

P-1 结束时必须形成一份协议冻结记录，至少固定以下内容；后续 P0–P4 不得随意改变，确需调整时记录变更原因与影响范围：

| 冻结项               | 内容                                                               |
| -------------------- | ------------------------------------------------------------------ |
| Skill 生命周期与状态 | 各状态定义、状态来源与转换规则                                     |
| Skill 与命令暴露     | Active Skill 与 Plugin 命令暴露关系、多 Skill / 多 Plugin 引用语义 |
| Ask 协议             | 请求、响应、取消及终态协议，`rejected` 的归属                      |
| 交互限制             | Turn 与 Workspace 的交互限制                                       |
| Authorization        | 权限判断顺序与各门禁边界                                           |
| Prompt 与资源加载    | Prompt 构建与 Skill 资源加载边界                                   |

### 14.4 全面执行准入标准

| 检查项        | 通过条件                       |
| ------------- | ------------------------------ |
| Skill 现状    | 已明确复用和新增边界           |
| Skill 状态    | 生命周期和状态来源明确         |
| Plugin 能力   | 命令暴露和授权职责明确         |
| Authorization | 权限判断矩阵完整               |
| Ask Contract  | 输入、输出和错误状态冻结       |
| Ask 生命周期  | 超时、取消、回答竞争行为明确   |
| Prompt        | 全局规则与 Skill 策略无冲突    |
| 测试          | 有现有行为回归基线             |
| 工单          | 每项有文件范围、验收标准和依赖 |

全部通过后，才适合进入连续编码阶段。

九项检查不能只靠文档评审通过：生命周期、权限隔离、取消竞争、协议兼容和回归测试必须附对应的测试或代码证据。

## 十五、调整后的分阶段实施计划

不建议一次性重构所有模块。

当前已有 Skill ResourceLoader、Authorization、AskHost 和 Plugin 命令分发实现，最合理的做法是保留可用基础，逐步拆分职责。

实施顺序调整为六个阶段，避免 Skill 和 Ask 同时进行大规模接口变化。

**P-1：现状核查与协议冻结**

首先执行。

目标：确定现有实现与目标设计的差异，冻结数据协议和职责边界。

- 执行 14.3 的 ARCH-001 – ARCH-007 核查工单（每项产出四要素）。
- 形成协议冻结记录（见 14.3）。
- 完成 14.4 的准入标准自检，并为每项附测试或代码证据。
- 保留现有能力并建立回归基线。

**P0：Skill 管理基础**

目标：建立统一 Metadata、状态管理和可信 Active Skill Context。

- 统一 Skill Metadata。
- 优先在现有 ResourceLoader 上扩展 Skill Registry 能力。
- 规范 Skill 生命周期状态（目标状态集见 2.4，最终以协议冻结记录为准）。
- 优化 Skill Context 构建。
- 先不改动 Plugin 命令执行链。

**P1：Ask Contract 与 Runtime**

目标：建立可靠的结构化信息收集协议。

- 标准化 Ask Schema。
- 加强 Runtime 校验。
- 增加 turnId 和 Turn 级限制。
- 接入 AbortSignal 并统一取消链路。
- 优化 Skip / Delegate 语义。
- 增加 Workspace 生命周期清理。
- 此阶段先调整 Runtime，接口稳定后再调整 UI。

**P2：Plugin 与 Authorization 整合**

目标：统一能力暴露和执行权限。

- 命令定义增加能力元数据。
- 拆分 Skill Gate 和 Grant Gate。
- 保留 Dispatch 二次校验。
- 规范可信 origin。
- 完善 Plugin View 和 Subscription 安全检查。

**P3：Prompt 与渐进式加载**

目标：在 Runtime 约束稳定后调整 Prompt 与加载策略。

- 修正 SYSTEM_PROMPT 工具数量冲突（Core Tools 六工具 + Interaction Tools 的 `ask`，与 Skill Usage / 提问规则去重）。
- 确认 Skill 正文可读性、工作区外存放、references 开放与 Prompt 生命周期。
- 消除重复 Ask Prompt，逐步替换 `askGuideBlocks()`。
- 取消正则式 Prompt 归属判断，改用结构化 Skill Context。
- 完善按需读取与资源加载约束。

**P4：集成测试与质量门禁**

目标：验证完整 Agent 任务链路、权限边界和交互生命周期。

- 增加结构化运行事件。
- 增加 Ask 效率指标。
- 补充权限边界测试。
- 补充端到端测试。
- 增加 Skill 加载性能和 Prompt Token 指标。

**阶段调整说明：不要把 Prompt 改造放在前面。** Prompt 是 Agent 的行为指导，Runtime 才是系统约束。先把 Runtime 做正确，再调整 Prompt，风险更低。

### 建议工单拆分

| 工单      | 内容                                     | 阶段 |
| --------- | ---------------------------------------- | ---- |
| ARCH-001  | Skill ResourceLoader 与现有加载机制核查  | P-1  |
| ARCH-002  | Skill Activation 和 Session 生命周期核查 | P-1  |
| ARCH-003  | Plugin Registry 与命令注册核查           | P-1  |
| ARCH-004  | Authorization 和 Grant 核查              | P-1  |
| ARCH-005  | Ask Tool / AskHost / IPC 核查            | P-1  |
| ARCH-006  | Prompt 构建和 Skill 注入核查             | P-1  |
| ARCH-007  | 现有测试与兼容性基线                     | P-1  |
| SKILL-001 | Skill Metadata 和 Registry 协议          | P0   |
| SKILL-002 | Skill 生命周期与状态管理                 | P0   |
| SKILL-003 | Skill 渐进式加载                         | P3   |
| SKILL-004 | Skill Context 与 Prompt 重构             | P3   |
| ASK-001   | Ask Contract 和 Schema 规范              | P1   |
| ASK-002   | Ask Runtime 校验增强                     | P1   |
| ASK-003   | Turn 级限制、AbortSignal 与取消链路      | P1   |
| ASK-004   | Skip / Delegate / Timeout 语义规范       | P1   |
| ASK-005   | Ask Prompt 去重与 Skill Policy 整合      | P3   |
| AUTH-001  | Skill Gate 与 Grant Gate 分离            | P2   |
| AUTH-002  | Trusted Origin 和 Dispatch 权限验证      | P2   |
| AUTH-003  | Plugin View / Subscription 安全审查      | P2   |
| OBS-001   | Skill / Ask 运行观测                     | P4   |
| TEST-001  | Skill / Ask / Authorization 集成测试     | P4   |

## 十六、最终建议：哪些保留，哪些重构，哪些不要做

这是我认为最重要的落地判断。

| 当前设计                  | 建议           | 原因                           |
| ------------------------- | -------------- | ------------------------------ |
| Pi ResourceLoader         | 保留           | 不需要重复造 Skill Loader      |
| SKILL.md                  | 保留           | 继续作为领域知识载体           |
| Skill Activation          | 重构           | 明确状态与可信运行时管理       |
| activeOwners              | 保留但明确语义 | 只控制能力暴露，不代表授权     |
| commandAccessOf           | 拆分内部决策   | 降低权限判断耦合               |
| askGuideBlocks            | 逐步替换       | 避免全量提问策略注入           |
| AskHost                   | 保留核心机制   | 幂等结算、超时、跳过机制有价值 |
| Ask Schema                | 重构           | 增加 Scope、Turn 和更完整校验  |
| Ask Tool Description      | 精简           | 只保留工具协议                 |
| SYSTEM_PROMPT             | 重构           | 消除重复规则和工具数量冲突     |
| 正则过滤 Skill Prompt     | 逐步退役       | 改用结构化 Context             |
| Skill 全量加载            | 不做           | 保持渐进式加载                 |
| Skill 直接授权 Plugin     | 不做           | 破坏权限边界                   |
| Ask 替代操作审批          | 不做           | 参数收集与授权必须分离         |
| 所有 Skill 都注入完整正文 | 不做           | 造成上下文膨胀                 |

### 最终架构原则

我建议将 WorkStudio 的 Skill 管理体系固定为以下六条：

1. **Skill 是 Agent 的业务知识和任务策略单元。**
2. **Plugin 是宿主提供的实际能力单元。**
3. **Skill Activation 控制 Agent 的能力暴露面，不代表执行授权。**
4. **Authorization 是所有受保护命令的最终权限判断入口。**
5. **Ask 是独立的信息收集协议，由 Skill 提供提问策略，Runtime 保证协议正确性。**
6. **Agent 负责理解和决策，Runtime 负责执行约束，Host 负责可靠交互。**

最终形成：

```plaintext
                 Agent
                   │
             Task Understanding
                   │
             Skill Matching
                   │
             Skill Runtime
                   │
          ┌────────┴────────┐
          │                 │
      Skill Policy      Skill Context
          │                 │
          └────────┬────────┘
                   │
              Agent Decision
                   │
          ┌────────┴────────┐
          │                 │
       Ask Runtime      Plugin Commands
          │                 │
       Ask Host        Authorization
          │                 │
       User Input      Command Dispatch
          │                 │
          └────────┬────────┘
                   │
              Agent Result
```

**我的最终判断：不要把 Skill 做成一个更复杂的工具注册系统，也不要把 Ask 做成一个依附于 Skill 的 UI 组件。**

Skill 应该是 Agent 的业务能力指导层，Ask 应该是 Agent 的结构化交互层，Plugin 应该是执行能力层，Authorization 应该是安全边界层。

这四个部分独立演进，但通过 Runtime 统一编排，才是 WorkStudio 后续支持更多插件、更多 Skill 和复杂 Agent 工作流时更稳妥的架构。

**实施顺序上，应先完成 P-1 现状核查与协议冻结，再进入 P0；不要先大规模修改 Prompt。** 应先把数据结构、状态机和运行时约束确定下来，再调整 Prompt，避免最终只是把原有耦合从代码搬到提示词里。

### 架构设计基线与实施规格书的区别

当前方案已经具备三个重要成果：

1. **架构方向明确**：Skill、Plugin、Ask、Authorization 不再混为一体。
2. **执行流程明确**：有了完整任务流、状态机和时序关系。
3. **重构边界明确**：知道哪些机制应该保留，哪些机制需要拆分。

但它还属于**架构设计方案，而不是最终实施规格书**。下一步不应继续扩展架构概念，也不应立即开始大规模编码，而应将现有 WorkStudio 代码逐项映射到这套目标架构，完成 P-1 核查，然后输出最终版实施工单。

这样可以避免在已有 ResourceLoader、AskHost 和 Authorization 基础上重复开发，也能确保后续每一个工单都有明确的修改范围、验收标准和回归要求。
