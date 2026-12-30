# Titan

> 一个把工作资料当一等公民的桌面工作台：一屏之内管理项目空间的所有资料，让 AI 基于全部资料做全局理解与智能执行；人机在同一份真实内容上读写，产物落回原处，核对发生在对象上。

![license](https://img.shields.io/badge/license-MIT-blue) ![node](https://img.shields.io/badge/node-%3E%3D22.12-brightgreen) ![platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey)

**简体中文** | [English](./README.en.md)

> 这份文档讲需求与重点模块：从工作资料为什么会在工具之间散落，到三条主张如何回应，再到领域模型、产品形态与整体架构，最后落到能力扩展、状态与通讯、开发方式。它回答「为什么是 Titan、重点模块如何设计」；实现细节由代码承载。
>
> 系统化设计见 [`docs/architecture.md`](./docs/architecture.md)：作用域 · 数据模型 · 契约 · 运行时 · 列表 / 视图 / 资源 · 扩展 · 验收。本文讲需求与重点模块，那里讲系统化设计；两文边界不重叠。

## 下载安装

[![Download](https://img.shields.io/badge/Download-Releases-2ea44f?style=for-the-badge)](https://github.com/Work-Agent/WorkStudio/releases/latest)

按钮进入 Releases 页面，在最新版本的 Assets 里按平台选择：macOS 选 `WorkStudio-mac-arm64.dmg`（Apple Silicon）或 `WorkStudio-mac-x64.dmg`（Intel），Windows 选 `WorkStudio-win-x64.exe`，Linux 选 `WorkStudio-linux-x86_64.AppImage`。

中国大陆用户可直接用腾讯云 COS 镜像，地址固定、随发版更新：

| 平台                | 安装包                             | 下载                                                                                                                     |
| ------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| macOS（Apple 芯片） | `WorkStudio-mac-arm64.dmg`         | [下载](https://esim-sdk-release-usa-1301618848.cos.accelerate.myqcloud.com/data/latest/WorkStudio-mac-arm64.dmg)         |
| macOS（Intel）      | `WorkStudio-mac-x64.dmg`           | [下载](https://esim-sdk-release-usa-1301618848.cos.accelerate.myqcloud.com/data/latest/WorkStudio-mac-x64.dmg)           |
| Windows（x64）      | `WorkStudio-win-x64.exe`           | [下载](https://esim-sdk-release-usa-1301618848.cos.accelerate.myqcloud.com/data/latest/WorkStudio-win-x64.exe)           |
| Linux（AppImage）   | `WorkStudio-linux-x86_64.AppImage` | [下载](https://esim-sdk-release-usa-1301618848.cos.accelerate.myqcloud.com/data/latest/WorkStudio-linux-x86_64.AppImage) |
| Linux（deb）        | `WorkStudio-linux-amd64.deb`       | [下载](https://esim-sdk-release-usa-1301618848.cos.accelerate.myqcloud.com/data/latest/WorkStudio-linux-amd64.deb)       |
| Linux（rpm）        | `WorkStudio-linux-x86_64.rpm`      | [下载](https://esim-sdk-release-usa-1301618848.cos.accelerate.myqcloud.com/data/latest/WorkStudio-linux-x86_64.rpm)      |

点击最左侧全局栏的「更新」可直接检查、下载并安装新版。自动更新在启动时后台检查并下载新版，运行期间每小时检查，发现新版时高亮左栏入口。更新源默认是 COS 镜像，可切到 GitHub Releases。

## 一、现状

### 1.1 垂直 Agent 的差异

| 维度     | Personal Agent | Coding Agent       | Work Agent（本项目）           |
| -------- | -------------- | ------------------ | ------------------------------ |
| 资料     | 少来源、云端   | 单一代码库         | 多来源、多格式、权限不一       |
| 内容     | 文本 / 会话    | 可执行、可验证     | 内容 + 数据（数据只给 schema） |
| 目的     | 完成一次任务   | 改对代码           | 在规则内完成业务操作           |
| 执行路线 | 检索 + 生成    | 生成 → 执行 → 验证 | 编排确定性工具，不生成代码     |

### 1.2 问题分析：两类代偿方案的缺口

办公日常的碎片集中在五个维度：来源、格式、版本、权限、语境。它们是工作本身的形态，不是缺陷。真正的成本在收敛：同一个交付物要过取材、理解、执行、回收、追溯、安全六道环节，每一道都要人重新找齐、转换、比对、确认。

动作不可复用、不可追溯，所以代价按任务数叠加（×N）。现状的两种应对都没有降低它：不用工作台，六道全部由人承担；用 Coding Agent，六道被改写成一次编程。

#### 五个维度：同一个交付物的五种身份

| 维度 | 一次任务里同时存在的                          | 每跨一次多做的动作 | 不收口的后果                                   |
| ---- | --------------------------------------------- | ------------------ | ---------------------------------------------- |
| 来源 | 本地文件夹、云盘共享、业务系统、网页、邮件    | 定位               | 找不全，也无法判断是否找全                     |
| 格式 | docx、xlsx、pdf、邮件、网页、画布             | 转换               | 转文本或截图后，表格关系、层级、批注、修订消失 |
| 版本 | 终版、终版(2)、系统导出、邮件副本、云盘在线版 | 比对               | 没有权威版本标识，改完才发现改的是过期文件     |
| 权限 | 云盘链接、系统角色、邮箱委托、目录 ACL        | 确认               | 可见性靠人逐一确认；权限只能按目录收窄         |
| 语境 | 模板、审批要求、部门口径、口头约定、历史先例  | 复述               | 每个任务重新补充，补的内容不进任何记录         |

#### 六道代价：每一道都要人重新收敛

| 环节 | 不收口时，人做的收敛动作                                                                     | 代价                                                         |
| ---- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| 取材 | 在五处入口各找一遍；下载副本、另存副本、邮件附件并存                                         | 找不全，也无法判断是否找全；取到旧版才发现                   |
| 理解 | 六种格式各用一套打开方式；转纯文本或截图；业务数据只见界面不见字段；规则散在文档与口头约定里 | 判据随工具变化；表格关系、批注、修订消失；规则每个任务重新补 |
| 执行 | 人是流程引擎：在多个界面里复制、比对、填写、提交；既无幂等，也无串行                         | 步骤不可回放；重复提交；后写覆盖先写                         |
| 回收 | 产物先落成文件，再由人搬回业务系统；导出 → 编辑 → 导入 往返                                  | 样式、公式、超链接、修订被破坏                               |
| 追溯 | 说不清结论基于哪份资料、哪一版；操作散在各系统日志里                                         | 复核只能重做一遍，换人从零开始                               |
| 安全 | 资料经邮件、共享链接、截图流转；权限只能按目录给；脱敏靠手工删                               | 谁看过无从追踪；没有到期回收，合规没有凭据                   |

六道不是一次性的：每个新任务都从取材重走一遍，动作不能复用、过程不能追溯，代价随任务数线性增长。

#### 两种代偿：代价只是换了支付方

| 代偿           | 谁付      | 代价变成什么                         | 缺口                                                     |
| -------------- | --------- | ------------------------------------ | -------------------------------------------------------- |
| A 不用工作台   | 人        | 六道手工重做                         | 人成为流程引擎，动作不可复用、不可追溯                   |
| B Coding Agent | 模型 + 人 | 六道改写成脚本：生成 → 执行 → 人核对 | 解析、字段映射、写回、验证都由脚本自理，普通用户无法确认 |

B 的六道没有消失，只是每一道都多了一次编程：每类来源重写解析，字段映射靠猜，写回只能落文件或模拟点击，失败只有堆栈，正确性靠人读脚本。

#### 归并

| 痛点簇                 | 缺口的能力                                           | 对应主张                 |
| ---------------------- | ---------------------------------------------------- | ------------------------ |
| 取材、理解、回收、安全 | 资料有唯一身份、只解释一次、写入只有一条通道         | **一条资源管道**         |
| 执行、回收             | 唯一状态，人的操作与 AI 执行同一入口，写入不互相覆盖 | **一棵状态树、一次投影** |
| 追溯、复用与门槛       | 内容可在原处读、改、核对，动作留痕                   | **内容表面独立**         |

五个维度不变，变的是谁来付收敛那笔代价：A 留给人，B 变成一次编程。Titan 把它收进管道。

### 1.3 三条设计主张

| 主张                     | 机制                                                               | 消除的问题                       |
| ------------------------ | ------------------------------------------------------------------ | -------------------------------- |
| **一条资源管道**         | 工作区的资料统一登记、只解释一次；人、页面与 AI 共用同一条读写通道 | 多套读写、格式耦合、副本失控     |
| **一棵状态树、一次投影** | 主进程持唯一状态；手动操作与 AI 执行同一个入口；界面只消费投影     | 写覆盖、人机两套逻辑、状态不同步 |
| **内容表面独立**         | 标签内容一律原生视图，人在原处直接读、直接改、直接核对             | 壳层遮挡、验证滞后               |

## 二、领域模型

**聚合根是工作区**：它同时是隔离边界、持久化边界与换代边界。工作区之下两条主线——文件（人用面）与会话（AI 用面）——消费同一份资源。

```
Workspace（聚合根）
├─ Files 文件
│   ├─ 分组 / 目录 / 查找（派生，可重建）
│   └─ 文档：查看 · 编辑 · 保存 · 检索 · 订阅
├─ Sessions 会话
│   ├─ 上下文：系统提示 · 资源地图 · 技能选中集
│   ├─ 消息与工具调用（真相在 pi）
│   └─ 运行时：流式 · 队列 · 模型档位
├─ Scene 现场：栏宽 · 打开集合键 · 助手形态
└─ View collection 打开集合：标签顺序 · 激活位 · 固定位

横向能力
├─ 插件：资源实现 + 页面 + 资源组 + 动作
├─ 设置：内置页面清单
└─ 浏览器：在线网页 + 自动化
```

| 实体       | 标识                             | 真相源                | 持久化            |
| ---------- | -------------------------------- | --------------------- | ----------------- |
| 工作区     | 路径                             | 工作区注册表          | 自描述文件        |
| 资源       | ref（scheme + authority + path） | 来源                  | 来源侧 + 派生层   |
| 会话       | 会话文件                         | pi 会话管理器         | 会话文件          |
| 插件       | 插件 id                          | 插件清单              | 插件根 / 安装目录 |
| 页面       | 插件 id 或设置页 id              | 插件清单 / 设置注册表 | 页面文件          |
| 模型与配置 | provider / model id              | pi 设置与凭证链       | 设置文件          |

## 三、产品形态

同一份资源有三种主语：文件说「我有什么」，会话说「我要做什么」，插件说「我有哪些能力」。三者不平权——会话不持有数据，插件不持有身份与状态，也不直接执行——所以定下主视角，产品形态就同时定了：

| 主视角 | 角色   | 产品回答的问题                 | 形态       | 另外两个的位置           |
| ------ | ------ | ------------------------------ | ---------- | ------------------------ |
| 文件   | 人     | 我有什么资源，用怎样的过程处理 | **Studio** | 会话是过程，插件是扩展   |
| 会话   | AI     | 我要做什么，过程中取哪些资料   | Chat       | 文件是上下文，插件是工具 |
| 插件   | 扩展者 | 我有哪些能力，能拼出什么桌面   | 虚拟桌面   | 文件与会话都只是能力窗口 |

三条路都成立，服务的工作不同。本项目选 Studio：

1. **产物是资料，不是对话**。岗位工作交付的是文档、表格、系统里的记录；对话可以丢，产物必须留。以会话为主视角，交付物还得从上下文里二次搬出去。
2. **核对只能发生在对象上**。正确性靠人在最终产物上确认；只有文件在场，才谈得上同一份、可回读、可实时核对，不必在过程记录里推断。
3. **扩展不能污染状态**。以插件为主视角，产品退回能力窗口的集合，文件与会话被各能力瓜分。

代价是产品比聊天框重：要有工作区、原生视图、本地文件与系统集成，「AI 在真实资料上动手、人当场核对」才成立。

工作台以助手对话为主要操作入口，文件是核对成果的依据，插件为当前工作区提供能力。

工作台按「资料 → 处理 → 核对成果」组织：

| 区域       | 职责                                                                                               |
| ---------- | -------------------------------------------------------------------------------------------------- |
| 全局栏     | 回到工作台、管理插件、检查更新、切换浅深色、打开设置或查看账号                                     |
| 标题栏     | 切换工作区与布局、新建任务和搜索。默认搜索正文，综合搜索匹配文件名、任务、已加载的邮件和业务入口   |
| 工作区导航 | 打开「我的工作」与固定标签，继续 AI 任务，浏览业务应用和工作资料。超过五条任务时按最近消息时间分组 |
| 中央助手   | 会话标签、执行状态、工具过程和可核对的成果                                                         |
| 右侧资料   | 标签页承载首页、文档、网页、审批和设置。通过「AI 引用」把本地文档带到助手输入框，确认后发送        |

「插件」占用全局栏右侧的工作区。回到「工作台」可继续原来的对话、草稿和文档。

点击标题栏的工作区名称，在当前窗口切换项目。点击列表右侧的 ↗ 在新窗口打开项目，已经打开的项目会直接切到对应窗口。并排测试时，点击标题栏的「AI 任务」可查看各工作区的进度，选择任务即可回到对应会话处理确认或提问。

网页默认共享网站登录状态。若两个项目要用不同账号测试同一网站，先关闭目标工作区的网页，再从工作区菜单进入「浏览器环境」，选择「独立浏览器环境」。该工作区会单独保留网站登录状态。网页快照始终按工作区保存。

拖动标题栏可将窗口移到其他屏幕。网页在资料区保留网址和浏览操作。
「我的工作」按工作区列出日清与审批入口、未读邮件、最近修改的文档和助手回复摘要。可在此切换目录、配置模型或用钉钉扫码登录 Simbalink。问候语使用当前登录账号的显示名。已登录但缺少显示名时，启动后会在后台自动补全，无需重新扫码。

钉钉插件提供待办统计时，首页按业务分类列出本人未完成的待办数量。点击分类、已逾期或今日截止即可查看相应清单。

默认使用业务工作模式，资料区优先。AI 工作模式扩大助手，专注模式收起助手。工作区记住分栏选择和手动调整的宽度。
编辑草稿在关闭、重读、批量关闭、切换工作区和退出前确认保存、放弃或取消；外部变更和保存失败保留草稿，允许另存副本。

## 四、整体架构

渲染层是多页面应用：工作台、助手、浮层、设置、欢迎页各自独立入口，共享同一个 `window.workStudio` 通讯桥与共享样式；每个页面只订阅自己消费的资源。

```text
Renderer pages
  shell / assistant / overlay / settings / welcome
        │ window.workStudio
        │ subscribe / command / notify / onUpdate
Runtime
  DomainRegistry · Dispatcher · 日志 / 存储 / 网络适配
Domains
  workspaces · resources · plugins
  shell · settings
  sessions · models · skills · thinking · extensions · tools · prompts · themes
Domain modules
  workspace：工作区生命周期组合（workspaces + resources + plugins）
  shell / settings / agent
Domain adapters
  files · web · sites · 插件 ResourceAdapter（按 Claim 认领 ref）
Agent Layer
  pi runtime · harness · tools · 会话持久化
        │ 官方扩展点
     pi SDK
```

- **Domain / Resource 是运行单位**：domain 按能力拆分（workspaces / resources / plugins / shell / settings，以及 agent 下的 sessions / models / skills / thinking / extensions / tools / prompts / themes），只声明状态、命令、订阅与推送；生命周期按依赖合并为 workspace / shell / settings / agent 四个 DomainModule，不再有 Capability、controller 或单独的生命周期接口。
- **工作区是 scope，不是 domain**：工作区作用域的资源在 resource 名里带 wsId（如 `workspace/<wsId>/resources`）；同一窗口内切换工作区，各工作区视图按自身标识订阅。
- **Runtime 管框架**：DomainRegistry、Dispatcher 与存储 / 日志 / 网络适配只处理跨领域机制，不承载业务状态。
- **DomainModule 拥有实现**：workspace module 管理工作区生命周期、资源森林与资源路由；插件注册表归 App；shell 管理窗口 / 视图 / 布局 / 主题；settings 管理设置 / 更新；Agent 引擎在独立 Agent Layer，由 AgentDomain 持有，并拆成 sessions / models / skills / thinking / extensions / tools / prompts / themes 域。
- **依赖显式排序**：DomainModule 声明 `dependencies`，DomainRegistry 按拓扑序 start、反向 stop；不引入 DI 容器。
- **App 是组合根**：只负责进程生命周期、窗口、视图 provider、IPC 与四个 DomainModule 的装配。
- **视图分两层**：窗口级系统视图（助手 / 浮层 / 捕获层）与内容标签（资源页 / 网页）分离；Views 只做承载、几何、显隐与栈序。
- **Layout / Scene 是窗口级契约**：布局由主进程计算，拖拽只是临时 preview；提交后写 scene，DOM 与原生视图消费同一份几何。
- **资源森林是 provider 管道**：文件列表按工作区产出森林，每个组是一棵树；插件注册表是 App 级独立资源，不走工作区森林。
- **Settings 是单页 domain 消费方**：所有卡片在一个页面内展开，更新状态是 `settings` domain 的 `updates` resource。
- **IPC 日志内建**：Dispatcher 直接记录请求地址、来源、耗时与结果；不引入 middleware，也不记录 input。
- **资源页与浏览器分开**：资源页由认领该 ref 的插件内容页承载（`plugin://<id>/content?ref=…`）；浏览器页整段旁路，直接由视图宿主导航。
- **单一通讯面**：渲染层只使用 `workStudio`，资源页 / 插件页通过 `window.extension` 暴露受限能力；不暴露裸 IPC。
- **依赖单向**：Renderer → workStudio → Runtime / Domains → Agent Layer → pi SDK。

## 五、能力扩展

### 5.1 一条管道，三种扩展

资料的寻址与读取只有一条通道：`ref` 是资源身份，资源路由按 `Claim` 把 `ref` 交给能处理它的 `ResourceAdapter`；拿到的条目交给认领该 `ref` 的插件内容页呈现给人，或经助手工具交给模型。写入只走命令，页面与助手共用一份实现。

| 层                | 认的标志                              | 职责                                                    | 谁提供                                   |
| ----------------- | ------------------------------------- | ------------------------------------------------------- | ---------------------------------------- |
| `ref`             | `scheme://authority/path`             | 资源身份；`file://`、工作区相对路径与绝对路径在入口归一 | 框架                                     |
| `ResourceAdapter` | `Claim`（扩展名 / 地址前缀 + 优先级） | `ls` / `find` / `read` / `grep` / `open` / `describe`   | 框架内建（本地文件 / 网页 / 站点）与插件 |
| 内容页            | 认领该 `ref` 的插件                   | `plugin://<id>/content?ref=…` 渲染、编辑                | 插件                                     |
| 本地文件操作      | `file://`                             | 定位、打开所在目录、复制路径、另存为、用默认应用打开    | 框架（`shell/native` 命令）              |

- **三条边界互不替代**：`file://` 是本地文件操作的边界，`ResourceAdapter` 是资源访问的边界，`Claim` 是资源归属与内容页选择的边界——资源能被助手 `read`，不代表它可被另存为原始文件。
- **结构聚合、内容归认领者**：`ls` / `find` 并发执行所有认领同一 `ref` 的适配器并合并去重；`read` / `grep` / `open` 落到优先级最高的认领者。
- **缺认领就是错误**：没有 `Claim` 命中且无内建适配器时，`read` / `grep` 返回 `not_found`，打开时报「没有插件认领资源」，不做通用查看器扇出。
- **通道是双向的**：读从 `ref` 往下走；写入只有一条路径——命令。

插件、设置、浏览器不是三套设施，而是这条通道上的三个位置：插件注册适配器与认领并自带页面，设置只占页面出口，浏览器整段旁路。差别只在谁拥有代码与生命周期、以及从哪里接进来。

| 承载       | 位置                                                                       | 拥有者与生命周期   | 扩展方式               |
| ---------- | -------------------------------------------------------------------------- | ------------------ | ---------------------- |
| **插件**   | 注册 `ResourceAdapter` + 清单 `claims` + 自带内容 / 设置页                 | 安装者：可装可卸   | 对外开放的唯一扩展形态 |
| **设置**   | 只占页面出口：框架自带页面，不经 `ResourceAdapter`                         | 框架：随版本发布   | 框架内新增一页         |
| **浏览器** | 整段旁路：实时视图直接嵌入；白名单域名整理成站点集合，随资源地图同步给侧车 | 框架：不随内容变化 | 内建，不逐站配置       |

```
┌──────────────────────────── Titan ─────────────────────────────┐
│                                                                │
│  插件                         设置                  浏览器      │
│  可安装包                     内置页面              内建运行时  │
│  ┌────────────────┐        ┌──────────────┐      ┌───────────┐ │
│  │ 注册面 + 页面   │        │ settings://   │      │ 在线网页  │ │
│  │ ResourceAdapter │        │ <id> 内置页面 │      │ 自动化    │ │
│  └───────┬────────┘        └──────┬───────┘      └─────┬─────┘ │
│          │                        │                    │       │
│          └───────────┬────────────┴────────────┬───────┘       │
│                      ▼                         ▼               │
│       资源路由 → ResourceAdapter          页面与视图宿主        │
└────────────────────────────────────────────────────────────────┘
```

**边界**（三者的所有权不重叠）：

| 维度   | 资源路由（框架）                                    | 侧车（pi + harness）                                                  | 形态（插件 · 设置 · 浏览器）                                                |
| ------ | --------------------------------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| 拥有   | `ref` 归一与路由、命令表、写路径、资源森林          | 会话、轮次、上下文、工具编排                                          | 插件：适配器与内容页；设置：页面与清单；浏览器：实时视图与自动化            |
| 不拥有 | 内容本身（真相在来源）                              | 资源实现、页面、状态树                                                | `ref` 身份、路由、写路径、会话、别的形态的东西                              |
| 入口   | 资源路由：`ref` → 适配器；本地操作走 `shell/native` | 5 个资源工具（`ls`/`find`/`read`/`grep`/`open`）+ `bash` 等操作型工具 | 插件：SDK 注册，装载时求值；设置：`settings.list`；浏览器：`browser_*` 契约 |
| 出口   | 带 `locator` 的条目 / 插件内容页入口                | 消息与工具调用（真相在 pi）                                           | 插件与设置：页面投影 + 白名单命令；浏览器：快照文件与站点集合               |

- **只经门面**：侧车与页面都不碰文件系统与来源协议；插件实现被路由调用，不反向驱动侧车。
- **身份不外包**：`ref`、路由与写路径归框架；插件只声明 `claims` 与 `ResourceAdapter`，不新建身份空间。
- **页面不越界**：插件页没有 Node，不直连 pi，只拿投影与白名单命令。
- **能力经工具暴露**：插件不给模型加代码执行；能力以确定性命令出现，侧车只编排。
- **实时视图直连**：浏览器由视图宿主直接导航，不进资源路由；网页只以快照文件回到资源森林。

### 5.2 浏览器：整段旁路

在线系统在服务端已经把「取 → 解释 → 呈现」走完了，交付物就是渲染好的页面；客户端再解一遍只会得到同一份结果的劣化副本。所以在线系统不重跑资源路由，直接用浏览器把实时视图嵌进来：不产生 `ref`，不经过 `ResourceAdapter`，也不开插件内容页。

```
实时（不经插件内容页）：
URL ─► 视图宿主 ─► WebContentsView 导航（共享浏览器 session）─► 实时视图（人看）
                                                                └ 快照 Markdown ─► sites/<domain>/

操作（不经资源路由）：
意图 ─► 自动化 click / type / submit ─► 站点自己完成

进入资源地图（不经 ResourceAdapter）：
sites/<domain>/*.md（已是 Markdown）─► 站点集合：域 → 逻辑路径目录 → 页面
                                       └─► 资源地图 ─► 侧车（下一轮可见）

人的入口（不经插件内容页）：
站点条目（标题 + URL）─► 视图宿主 ─► WebContentsView 导航 ─► 实时视图（真实网页）
```

| 环节 | 浏览器                          | 插件资源                                    |
| ---- | ------------------------------- | ------------------------------------------- |
| 取数 | 导航                            | `ResourceAdapter` 的 `ls` / `find`          |
| 解释 | 站点自身（服务端 + 浏览器内核） | 认领的 `ResourceAdapter` 的 `read` / `grep` |
| 结构 | 树：域 → 路径目录 → 页          | 适配器自述或工作区文件枚举                  |
| 选择 | 无：只有一条路                  | `Claim` 认领 → 插件内容页                   |
| 写入 | 自动化操作站点界面              | 命令                                        |

- **共享 session**：所有网页标签共用一个浏览器会话，登录态、cookie 与缓存一致；临时标签与整理出的站点内容同源。
- **导航直连**：打开 = 视图宿主让 WebContentsView 导航；不预取、不解码、不产生 ref，也不订阅变更。
- **快照不经过插件内容页**：浏览器交出的就是 Markdown，直接按文档登记，没有自己的解释环节；检索与侧车读取与本地文档同一套。
- **人看实时页面，侧车看投影**：侧栏的站点条目展示快照头部的页面标题与 URL；普通 URL 页点开即在实时视图里导航到该 URL（同一 URL 已打开则激活），同 URL 的 SPA 屏在实时视图里按 `entry + steps` 重放回该屏（复用已打开的应用标签，不重载文档），侧栏打开的是只读快照；快照 Markdown（正文 + 可访问性结构）服务侧车与资源地图。
- **快照属应用管理的空间**：站点内容写在应用管理的 `sites/<domain>/` 下，只有浏览器写入；用户不直接编辑，所以不存在「外部改动」语义，也不进写队列。
- **页面身份 = 真实 URL + 逻辑路由**：站点按 `host[:port]` 分组（同一主机的不同端口是不同站点）；普通页面的路由由 URL pathname 分段推导；同 URL 的 iframe SPA 屏在菜单点击时追加逻辑路由（点击路径）。快照按「域 → 逻辑路径目录 → 页」建树，资源地图按这棵树注入。
- **两种模式共用一套快照模型**：URL 直达页按地址打开，`steps` 为空；操作序列屏记录 `entry`（起点）、`steps`（点击 / 悬停序列）与 `fingerprint`（内容指纹），身份仍是真实 URL + 逻辑路由。旧快照缺少这些字段时按 URL 或虚拟路由兼容读取；重放或核对失败时退回只读快照。
- **白名单域 = 采集域**：域下多页转 Markdown 后入集合；名单外只作临时标签，不落盘、不进资源地图。
- **自动化 = CDP 操作 + 注入提取**：点击 / 输入 / 滚轮 / 后退走 `webContents.debugger` 的 `Input.*`，截图走 `Page.captureScreenshot`；网页标签 UA 按当前 Chromium 主版本使用对应平台的桌面 Chrome UA；选择器支持 CSS（默认）、`text=` 与 `xpath=`，并在同源 iframe 内一起解析；页面与下拉/虚拟列表支持真实滚轮滚动（`browser_scroll`），点击未渲染的选项时自动滚动弹层查找；正文（Readability）、可访问性结构与可交互性标记由注入遍历产出，同源 iframe 一并遍历（登录表单与壳页面正文都在子帧里），隐藏模板与超长动态链接不进入正文——都是浏览器能力的内置模块，随应用打包，不依赖页面配合。
- **注入不改站点**：提取与标记层在页面内即时生效、关闭即撤，不留持久副作用；页面仍然无桥、无 Node。
- **自动化只给侧车**：`browser_*` 是唯一入口，页面、插件、命令都不暴露这层能力；人直接操作实时视图，工具层只依赖操作型契约。
- **没有 edit**：网页没有草稿与编码环节，写入只发生在站点内部。
- **本地 HTML 走插件页面**：只有 `live` 能力才选择浏览器表现层。
- **调研不占标签**：联网搜索与网页正文读取由内置 `web_search` / `web_fetch` 在服务端完成（经模型同一中转网关的 `/v1/tools/search`、`/v1/tools/fetch` 转发到 TokenHub），不新开浏览器标签；浏览器自动化只用于需要用户看见、登录、交互、必须 JS 渲染或要在浏览器面板展示的页面。外部内容按不可信数据处理，结果附来源 URL，凭据不可用时工具对模型隐藏。

#### 快照文件

一个站点页面对应一个 Markdown 文件，三段一次写入：

```text
---
url: https://example.com/reports/2026-q1
title: 2026 年第一季度经营分析
route: ["reports", "2026-q1"]        # 仅同 URL 的 SPA 屏需要显式逻辑路由
entry: "https://example.com/reports" # 操作序列起点；URL 直达页缺省即 url
steps: [{"type":"click","label":"2026 年一季度","role":"menuitem","selector":"[id=\"report-q1\"]"}]  # 仅操作屏记录
fingerprint: "9f2c4a1b7d0e5c33"      # 内容指纹：重放后核对是否同一屏
excerpt: 收入、成本与毛利的分季度对比……
domain: example.com
capturedAt: 2026-04-02T09:31:00Z
---

<Readability 正文>

## 可访问性结构

main   "经营分析"   #content > main
button "导出"       button.export
table  "季度对比"   table:nth-of-type(1)
```

| 段       | 内容                                                                                                                                 | 谁用                                                |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| 头部     | `url` · Readability 的 `title` / `excerpt` · `route`（SPA 屏）· `entry` / `steps` / `fingerprint`（操作屏）· `domain` · `capturedAt` | 集合行（标题 + 网址）、打开入口、身份去重、重放核对 |
| 正文     | Readability 提取的正文 Markdown                                                                                                      | 侧车上下文、检索                                    |
| 可访问性 | landmark / 标题层级 / 交互元素的 role · name · selector                                                                              | 自动化定位、结构核对                                |

- **快照文件名**由路径或路由末段的 slug 和身份哈希组成。站点采集按源与路径去重，单独保存的网页按完整 URL 区分单据，包括查询参数和片段。同一网址下的不同菜单页面按完整逻辑路由分别保存。
- **正文是投影不是原文**：不用于回写，也不作为人的阅读入口；站点内容只能回站点改，人看的是实时页面。
- **可访问性段是索引**：侧车默认只取正文，需要定位或核对结构时才读尾部。
- **三段各有归属**：`url` 是回对在线页面的唯一凭据；Readability 提供可读正文与概述；可访问性结构让自动化不必靠视觉猜位置。
- **操作屏可重放**：`steps` 记录动作（`click` / `hover`）、可访问性标签与角色、CSS 选择器及所在子帧；重放通过真实鼠标事件执行，复用当前标签，不重载文档。单页重新采集沿用同一身份；没有 `steps` 的旧虚拟屏退回整站重采。
- **工具面准确寻址**：`sites://` 的 `ls` 条目与 `read` / `grep` 结果携带 `snapshotType`、`route`、`entry`、`steps`、`fingerprint` 与唯一 locator；`open` 打开对应只读快照；`browser_open` 传快照 ref 时按 `entry + steps` 重放实时屏；`browser_read` / `browser_save` 回报并保留操作屏身份。

### 5.3 插件：资源适配器与内容页

插件接入资源分两处登记：清单的 `claims` 声明它认领哪些 `ref`（扩展名 / 地址前缀 + 优先级），`definePlugin` 导出的 `resources` 注册 `ResourceAdapter` 提供读写能力，`pages.content` 提供内容页。框架只做路由，不解释格式；在线网页不进这条通道（见 5.2）。

```
读：
ref ─► 资源路由（归一 ref、按 Claim 找认领者）
    ─► ResourceAdapter（ls / find / read / grep / open）
    ─► 条目（带 locator）或打开目标（ref + locator）
           ├ 内容页  ─► plugin://<id>/content?ref=…（渲染 / 编辑）
           └ 助手    ─► read / grep 结果进上下文

写：
命令 ─► 插件实现 ─► 数据更新 ─► 广播（订阅者刷新）
```

| 项              | 职责                                                                                            |
| --------------- | ----------------------------------------------------------------------------------------------- |
| `resource`      | 清单 `claims`：扩展名 / 地址前缀 + 优先级；同 `ref` 冲突取最高 `priority`，同优先级先登记者胜出 |
| `adapter`       | `ls` / `find` / `read` / `grep` / `open` / `describe`；`read` 与 `grep` 必填                    |
| `page`          | 内容页由认领该 `ref` 的插件提供，宿主只负责开标签并把 `ref` / `locator` 送进去                  |
| `resourceGroup` | 插件贡献的侧栏资源树；与系统资源组共用 `ResourceNode` 契约                                      |
| `action`        | 地址栏动作                                                                                      |
| `command`       | 写入与业务操作；助手与页面同一实现                                                              |

- **能力按需实现**：只提供内容的适配器可以省略 `ls` / `find`（框架按工作区路径枚举），但必须实现 `read` 与 `grep`。
- **认领与能力分开**：`Claim` 只决定内容页归属，适配器才决定能不能读；插件能打开不代表助手能完整读取，反之亦然，二者分别验证（契约测试覆盖 Claim / open / read / grep）。
- **两类页面归属不同**：`pages.content` 是资源页，地址与键由框架生成为 `plugin://<id>/content?ref=…`；`pages.settings` 是插件配置 / 详情页，页面由插件提供，但清单、入口与 `ref` 归设置面（全局栏的插件管理、安装时详情）。两者共用同一套页面装载与白名单桥。

关键决策：

- **`ref` 是身份**：`scheme://authority/path`；不带格式、出口、表现层。`file://`、工作区相对路径与绝对路径在路由入口归一到绝对 `file://`，页面地址、标签身份、订阅 key 与命令参数都取归一后的写法。
- **`Claim` 是归属**：扩展名 / 地址前缀 + 优先级；框架不嗅探字节、不做内容探测。
- **打开由认领决定**：先让认领适配器的 `open` 解析出打开目标，再由页面路由生成 `plugin://<id>/content?ref=…`；没有插件认领即失败（「没有插件认领资源」），不退回通用查看器。
- **写入只有命令**：插件写入、页面操作与助手执行走同一份命令实现，取消、授权与审计只有一处。
- **助手读取是资源出口**：`ls` / `find` 聚合所有认领者；`read` / `grep` / `open` 走优先级最高的认领者，不扫文件系统——进来的是资源地图选中的 `ref`，出去的是带 `locator` 的条目。
- **本地文件由内建适配器兜底**：`file://` 由内建适配器认领，所以本机文件总能 `read` / `grep`；扩展名有插件认领时，助手读取路由到该插件适配器。

最小接入示例（清单 `claims` + 引擎 `definePlugin`）：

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
    // 键是插件域内的资源名；同域多个适配器共享清单 claims
    markdown: {
      async read(ref) {
        // 返回条目，每条至少带 locator；本示例只展示契约形状
        return [{ locator: `${ref}#L1`, title: ref, text: '' }];
      },
      async grep(ref, query) {
        return [];
      },
      // 省略 open 时宿主按 ref 打开：plugin://<id>/content?ref=…
    },
  },
  commands: {
    // 写入与业务操作：目标 ref、内容与授权都走命令
  },
});
```

#### 插件包、zip 与可安装清单

插件是一个自包含目录：`package.json` 的 `workstudio` 字段声明 id / label / pages / skills / claims / permissions；`exports["./workstudio"]` 指向 `definePlugin` 的 ESM 入口，`commands.json` 由构建生成。插件以 zip 分发，一个 zip 只装一个插件。需要读取工作区会话或调用宿主模型的插件须在 `permissions` 中逐项申请并说明用途与关闭影响；插件列表为每项权限提供开关，安装与升级后默认开启，用户可逐项关闭，未声明或已关闭的调用一律拒绝。

```text
plugin-docx.zip
├── package.json
├── dist/engine.js
├── commands.json
├── dist/page/...
└── node_modules/        # 可选；依赖由插件自己 bundle
```

| 来源     | 写法                                         | 落盘                                 |
| -------- | -------------------------------------------- | ------------------------------------ |
| 远程 zip | `https://.../plugin.zip#sha256=...`          | `<appData>/plugins/installed/<id>/`  |
| 本地 zip | `~/Downloads/plugin.zip`                     | `<appData>/plugins/installed/<id>/`  |
| 本地目录 | 绝对路径                                     | 复制到 `installed/<id>/`，源目录不动 |
| 注册表   | `catalog:<id>`，由清单条目给出 URL 与 sha256 | `<appData>/plugins/installed/<id>/`  |

**可安装清单是独立注册表**（Work Studio Plugin Registry），不再随应用源码维护：

- 一个插件一个条目 JSON，CI 校验字段、id、版本与 sha256，合并后生成 `index.json`；
- 条目字段：`id` / `name` / `description` / `version` / `source` / `sha256` / `repo` / `tags` / `category`；`source` 必须是自包含 zip，`sha256` 固定具体产物；
- 启动时先读缓存，后台立即检查插件更新，之后每 4 小时检查一次。后台请求可带条件头，打开插件面板或手动刷新时强制拉取 `index.json`。默认使用腾讯云 COS 镜像，可在插件面板切到 GitHub raw。拉取失败时回退缓存并标记 `stale`；
- 清单只负责发现：安装仍以 zip 内的 manifest 为准，清单 id 与 manifest id 必须一致；
- 两个渠道各自提供自洽的 `index.json`：COS 镜像条目的 `source` 指向镜像内的 zip，GitHub 渠道指向 Releases；应用按条目地址下载，不改写 URL；
- 注册表用 `builtin: true` 标记随安装包分发的插件；打包时按条目下载、校验 sha256 后放入 `out/plugins/`，启动时播种到 `installed/`。内置 id 仅接受对应的目录更新或内置包恢复；插件缺失或损坏时可在管理页离线恢复，保留插件数据；
- 全局栏「插件」角标显示有新版本的已安装插件数量。保存并关闭相关插件页面后，可在插件面板逐个更新或点击「全部更新」。批量更新按顺序执行，单项失败会提示原因并继续处理其他插件，取消会停止后续更新。

注册表契约见 [`docs/plugin-registry.md`](./docs/plugin-registry.md)。

安装流水线：

```text
source（catalog:<id> / URL / zip / 目录）
  ─► 下载 ─► 校验 sha256 ─► 解包 ─► 校验 manifest / 入口 / commands.json
  ─► staging ─► 原子替换 installed/<id> ─► 激活
```

- **目录即真相**：不维护 `installed.json`；启动扫描 `installed/<id>/package.json`，id、版本与页面都从包内读取；
- **坏包可见**：解析失败或目录名与 manifest id 不一致时保留为 `broken`，仍可卸载；
- **安装与加载分别报告**：提交完成代表包已原子换入 `installed/<id>`；激活失败保留包并记录错误，可重载或卸载；安装失败回滚旧版本；
- **原子替换**：旧包先移入 `recovery/`，新包换入后再清理；启动时恢复中断的替换；
- **远程必须带 sha256**：注册表条目显式给出；手动 URL 用 `#sha256=`；本地 zip 只计算不比对；
- **zip 自包含**：依赖 bundle 进 `dist` 或随 zip 带 `node_modules`；安装时不跑 npm；
- **开发档与安装包分档**：判据是「有没有装成包」加上构建档——正式安装包 Titan 使用运行档 `WorkStudio`（`com.qingo.workstudio`），源码运行（`pnpm dev`、`electron .`、`preview`）与本地 `pnpm package` / `make` 产出的 Titan Dev 包使用运行档 `WorkStudio Dev`（`com.qingo.workstudio.dev`），显式 `--user-data-dir` 优先。正式档由发布流程显式标记（`wsFlavor: release`），缺标记一律按开发档处理；档案目录（userData、Chromium 数据、日志、数据根指针）只解析一次，两档目录完全不重叠。业务数据仍可用 `--data-dir` / `WA_DATA_DIR` 覆盖；
- **插件目录统一**：`<appData>/plugins/` 下只有 `installed/`、`staging/`、`recovery/`、`tmp/`、`data/`、`catalog/`；与工作区无关，和 `agent/` 下的 pi 资源分开；
- **卸载**：撤销注册、关闭插件页面、删除包目录；配置默认保留，显式清除才删 `data/<id>`；
- **任务只属于当前进程**：下载字节进度、校验、提交、激活分阶段报告；取消只在提交前生效，不承诺重启续传；
- **热装卸**：安装 / 卸载即时生效；ESM 模块本体留在进程内存，重载通过新的模块地址拿到新实例，属已知限制。

### 5.4 设置：只占页面出口

设置不碰资源路由：没有 `ResourceAdapter` 与 `Claim`，只有页面与清单。它收两类页：框架内置页与插件设置页。

- **框架内置页**：清单与页面都由主进程拥有，页面目录与插件页分开；
- **插件设置页**：页面由插件提供（`settings` 入口），用来管理该插件的配置；从侧栏插件列表进入，安装完成后即可作为该插件的 home；
- `settings.list` 投影内置页清单；插件设置页从侧栏插件列表进入，`views.open({ type: 'settings' })` 按 ref 打开；
- **ref 自带 scheme**：内置页为 `settings://<id>`，插件设置页为 `settings://plugin.<id>`；标签集合、地址栏与页面会话都按 ref 认它；
- 物理装载与插件页共用 `app://page` 协议、preload 桥、主题广播与会话生命周期；
- 新增内置设置 = 加一页 + 一条清单；插件设置页随插件版本走；两者都不单独进安装与信任流程；
- **模型与配置页**：新增自定义模型默认写出 `compat.supportsDeveloperRole: false`（第三方端点普遍只接受 `system` 指令角色）；已有模型配置不回写、不迁移。
- 页面只读自己的分区与白名单命令，不直连来源。

| 设置入口         | 用户任务                                                                                                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 外观与主题       | 浅色 / 深色 / 跟随系统；内容视图按百分比缩放                                                                                                                             |
| 偏好设置         | 明确区分应用默认与当前工作区覆盖；恢复继承，保存前保护表单修改                                                                                                           |
| 模型连接         | 账号入口置顶；供应商下展开其模型列表；「登录」打开授权页/登录页，provider 回调本机回环后由主进程换 token 写库；只有未声明授权页的供应商才走 API Key 配置；退出统一清凭证 |
| 账号             | 管理 Titan 登录、查看同步状态及提交诊断。企业登录后自动同步客户端与公司插件版本、Agent 使用计数及脱敏诊断                                                                |
| 能力管理         | 插件注册表、技能、助手扩展分别展示来源、作用域和真实运行状态                                                                                                             |
| 资源诊断         | 使用资料栏同一份来源状态、计数和错误；高级注册信息按需展开                                                                                                               |
| 存储、关于与更新 | 常用位置和版本状态优先，高级路径按需展开                                                                                                                                 |

外观属于应用级偏好，切换工作区与重启后保留；主题只有浅色 / 深色 / 跟随系统三种语义。界面缩放通过内容视图的缩放百分比生效，壳层布局不被缩放；Ctrl+滚轮与「视图」菜单可调整缩放，Ctrl+0 恢复 100%。外部网站和文档自身的预览配色保持原样。

## 六、状态与通讯

### 6.1 三级状态

| 级别          | 拥有                                                                                           | 生命周期   | 持久化                                                                            |
| ------------- | ---------------------------------------------------------------------------------------------- | ---------- | --------------------------------------------------------------------------------- |
| **App**       | 模型目录、凭证、插件安装、Pi 包、全局设置、系统视图、工作区列表、当前工作区                    | 进程       | `agentDir` / 官方凭证链                                                           |
| **Workspace** | 项目设置、资源森林、资源路由、标签视图、UI 现场、页面 / 写会话、会话索引、浏览器策略、派生数据 | 打开工作区 | `workspace.json` / `ui-state.json` / `settings.json` / `sessions/` / `resources/` |
| **Session**   | pi runtime、消息、轮次、队列、上下文（资源地图版本、AGENTS、技能激活）                         | 会话       | `sessions/*.jsonl`                                                                |

- **工作区生命周期由 App 管理**：同一工作区只显示在一个窗口中。切换项目或关闭其中一个窗口时，只要还有工作区窗口打开，后台任务就能继续运行，标签、布局和会话也会保留。移除工作区或关闭最后一个工作区窗口时释放相应视图。
- **Session 真相在 pi**：切换会话委托 pi；Titan 只持投影，技能激活随会话上下文解析。
- **资源、页面、技能是加载方式**：App 装全局资源，Workspace 装工作区资源，Session 只激活；目录全部在 App 私有数据目录，不读 `~/.pi` 或真实工作区 `.pi`。
- **能力作用域**：助手扩展保留 Pi 包的用户级 / 项目级配置；技能启用状态归工作区，本轮选择只限定当前请求。
- **切换语义**：工作区切换加载或恢复目标台面；会话切换委托 pi 并重绑事件桥。
- **任务状态**：助手按实际执行报告运行、停止中、已停止、未确认、失败与结束。停止等待运行时确认，已完成的文件操作不会撤销；重试重新发送原请求，可能有副作用时先提示检查成果。执行结束不代表用户已核对成果。
- **安装状态**：插件下载展示实际字节进度，校验、安装、加载分别报告。取消等待当前步骤返回；失败可以重试或更换来源，完整性校验失败必须更换来源。切换管理页仍可从资料栏查看当前任务；关闭前等待取消确认。任务进度属于当前进程，不承诺重启续传。

### 6.2 通讯

| 通道                     | 方向                     | 语义                                                    |
| ------------------------ | ------------------------ | ------------------------------------------------------- |
| `workStudio.subscribe`   | 渲染 → 主进程            | 订阅 `(domain, resource)`，返回 snapshot 并建立后续推送 |
| `workStudio.unsubscribe` | 渲染 → 主进程            | 取消订阅                                                |
| `workStudio.command`     | 渲染 → 主进程            | 有回复命令，返回 `ok/data` 或错误                       |
| `workStudio.notify`      | 渲染 → 主进程            | 无回复命令                                              |
| `workStudio.onUpdate`    | 主进程 → 渲染            | snapshot / patch / event 帧                             |
| `window.extension`       | 资源页 / 插件页 → 主进程 | 受限的资源页面命令与内容总线                            |

- **snapshot / patch / event**：订阅先返回完整快照；后续只推变化。资源是订阅和推送的最小单位。
- **命令回执**：command 始终返回带 `ok` 的结果；notify 不等待结果。
- **内容页**：资源页 / 插件页只暴露 `window.extension`；内部通过 workStudio 资源命令与 `ws:bus` 完成内容投递、保存、重载与动作。
- **单写者**：渲染层不直接改主进程状态；页面无 Node、无裸 IPC。
- **切换语义**：工作区视图按所属作用域持续订阅。会话切换重绑对应的 Agent 运行时，订阅随视图生命周期清理。

## 七、开发

### 7.1 环境与启动

- Node.js ≥ 22.12，pnpm ≥ 12

```bash
pnpm install
pnpm dev      # 开发模式（Vite HMR）
```

安装包首次启动没有工作区时，先弹原生目录面板让用户选（这个面板同时就是 macOS 的目录授权入口）；取消则落到 `~/WorkStudio` 并建好。文件系统根目录永远不会被登记为工作区——安装包从 Finder 启动时 cwd 是 `/`，不能拿它当默认工作区。开发模式直接以仓库目录为工作区。

首次安装要下载 Electron 二进制。**中国大陆网络环境**下下载缓慢或失败时，可用镜像或代理（二选一，`pnpm install` 前生效）：

```bash
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/          # 镜像
export https_proxy=http://127.0.0.1:7890 ELECTRON_GET_USE_PROXY=true   # 代理
```

出现 `Error: Electron uninstall`、或 `node_modules/electron/path.txt` 为空，说明二进制补齐步骤被跳过（如 `--ignore-scripts`）。Electron 44 起上游不再自带安装脚本，下载由本项目的 `postinstall` 负责，补跑一次即可：

```bash
node node_modules/electron/install.js
```

内置网页工具（`web_search` / `web_fetch`）的部署级配置，不向模型暴露；不配置时沿用预置供应商的网关与登录凭据（`simbalink`，TokenHub API Key 与模型共用）：

| 环境变量                                                           | 默认                 | 说明                           |
| ------------------------------------------------------------------ | -------------------- | ------------------------------ |
| `WS_WEB_TOOLS_SEARCH` / `WS_WEB_TOOLS_FETCH`                       | 开启                 | 设为 `0` / `off` 关闭对应工具  |
| `WS_WEB_TOOLS_BASE_URL` / `WS_WEB_TOOLS_API_KEY`                   | 预置供应商网关与凭据 | 覆盖网页工具网关地址与 API Key |
| `WS_WEB_TOOLS_MAX_QUERIES` / `WS_WEB_TOOLS_RESULT_LIMIT`           | 4 / 8                | 单次查询词上限与返回来源上限   |
| `WS_WEB_TOOLS_SUMMARY_CHARS` / `WS_WEB_TOOLS_FETCH_CHARS`          | 600 / 16000          | 单条摘要与网页正文截断字符数   |
| `WS_WEB_TOOLS_SEARCH_TIMEOUT_MS` / `WS_WEB_TOOLS_FETCH_TIMEOUT_MS` | 20000 / 30000        | 搜索与抓取请求超时             |
| `WS_WEB_TOOLS_SEARCH_INTERVAL_MS`                                  | 200                  | 搜索串行最小间隔（限速）       |
| `WS_WEB_TOOLS_MAX_RESPONSE_BYTES`                                  | 5 MiB                | 单次响应大小上限               |

### 7.2 常用脚本

| 命令                  | 说明                                                    |
| --------------------- | ------------------------------------------------------- |
| `pnpm dev`            | 启动开发模式（支持 Vite HMR）                           |
| `pnpm dev:plugins`    | 先同步内置插件，再启动开发模式                          |
| `pnpm run build`      | 仅编译三端产物到 `out/`（不打包）                       |
| `pnpm run preview`    | 用已编译产物启动应用（验证生产构建）                    |
| `pnpm run package`    | 打包为未压缩应用目录，输出到 `dist/`                    |
| `pnpm plugins:sync`   | 按注册表 `builtin` 同步内置插件到 `out/plugins/`        |
| `pnpm plugins:mirror` | 把注册表插件包与 `index.json` 镜像到 COS（需 COS 凭据） |
| `pnpm icons`          | 由 `build/icon.svg` 重生成各平台图标与位图              |
| `pnpm run make`       | 生成当前平台的安装包，输出到 `dist/`                    |
| `pnpm run release`    | 构建并发布（需配置 publish 凭据）                       |
| `pnpm run typecheck`  | TypeScript 类型检查                                     |
| `pnpm run lint`       | oxlint + oxfmt 代码检查                                 |
| `pnpm run lint:fix`   | 自动修复代码风格                                        |
| `pnpm run verify`     | 一次性跑 CI 同款检查（typecheck / lint / build）        |

`pnpm verify` 按 `typecheck → lint → build` 顺序执行，与 CI 的 js job 同源。

`package` / `make` 产出 Titan Dev，macOS 的 bundle 文件名为 `WorkStudio Dev.app`，应用标识为 `com.qingo.workstudio.dev`，数据、钥匙串条目与系统身份都不碰正式安装包；安装包只由 `release` 与 Release workflow 产出。

### 7.3 项目结构

```
├── src/
│   ├── main/
│   │   ├── app.ts / index.ts      # 组合根 / Electron 入口
│   │   ├── runtime/               # DomainRegistry / Dispatcher / storage / log / net
│   │   ├── domains/               # workspaces / resources / plugins / shell / settings / agent
│   │   └── agent/                 # Agent Layer：pi runtime / harness / tools / sessions
│   ├── preload/                   # 多页面与内容视图的 preload 契约
│   ├── renderer/
│   │   ├── pages/                 # shell / assistant / overlay / settings / welcome
│   │   └── shared/                # 跨页面 API、domain 与样式
│   └── shared/                    # 主/渲染共享类型与样式
├── scripts/                       # 发版 / 内置插件同步 / 图标生成等构建脚本
├── build/                         # 应用图标：icon.svg 为设计源，其余为生成产物
├── RELEASING.md                   # 发版与 SDK 发布规则
├── docs/                          # 系统化设计（architecture / plugin-registry）
├── electron.vite.config.ts        # 三端构建配置（main / preload / renderer）
├── electron-builder.yml           # 打包配置（目标平台、fuses、签名）
└── tsconfig.json
```

### 7.4 构建与打包

- 构建产物 `out/{main,preload,renderer}` 与打包产物 `dist/` 都不进版本库。
- 应用图标的设计源是 `build/icon.svg`，`pnpm icons` 由它生成 `icon.icns` / `icon.ico` / `icons/*.png` 与开发态 Dock 用的 `icon.png`；生成物一并提交，打包与 CI 不需要光栅化环境（重新生成需 `rsvg-convert`）。
- 打包前会执行 `pnpm plugins:sync`：读取注册表 `index.json`，把 `builtin: true` 的条目下载并校验到 `out/plugins/`；应用首次启动再播种到数据根的 `plugins/installed/`。
- 本地开发要看到内置插件，先执行一次 `pnpm plugins:sync`（需要网络，可走代理）：`out/plugins/` 只由该脚本写入（每次同步前清空），`pnpm build` 与 `pnpm dev` 都不动它。
- macOS 构建使用 **Developer ID Application** 证书签名（hardened runtime + 公证）：本地构建从钥匙串自动发现证书（需先在 Apple Developer 创建并导入）；CI 由 Release workflow 从 secrets 导入 p12。fuses 会改写二进制，electron-builder 在改写后重签。签名是应用内静默更新的前置条件——Squirrel.Mac 校验更新包与当前应用的代码签名一致（Team ID），ad-hoc 签名的副本无法静默升级到签名版本。
- 安装包在对应平台（或 CI）上产出：macOS 主机默认只产 mac 目标，Windows / Linux 目标交给 CI。

发版由 tag 触发：tag 版本必须与 `package.json` 的 `version` 一致，否则打包任务直接失败。

```bash
# 1. 改 package.json 的 version，与将要打的 tag 保持一致
git commit -am "chore: release v0.1.1"
git push

# 2. 打 tag 并推送，触发 Release workflow
git tag v0.1.1
git push origin v0.1.1
```

workflow 先跑与 CI 相同的 verify（typecheck / lint / build），并判定 SDK 是否需要发布；通过后在 macOS（单 job 双架构，产出唯一 `latest-mac.yml` 更新 feed）、Windows、Linux 上分别打包，汇总为该 tag 的 GitHub Release。tag 名含 `-`（如 `v0.2.0-beta.1`）时标记为 prerelease，不会成为下载按钮指向的最新版本。合入 workflow 后推首个 tag 即产出首个 Release。配置了 COS 凭据时，安装包同时镜像到腾讯云 COS，供中国大陆用户切换更新源。

SDK 只在其 `packages/sdk` 版本高于 npm 已发布版本时发布；没有变化的 release 跳过 npm。发布判定、版本规则与 npm 认证（Trusted Publisher，无需 token）见 [RELEASING.md](RELEASING.md)。

macOS 构建需要仓库配置以下 Actions secrets：

| Secret                        | 说明                                             |
| ----------------------------- | ------------------------------------------------ |
| `MAC_CERTIFICATE`             | Developer ID Application 证书 p12 的 base64 编码 |
| `MAC_CERT_PASSWORD`           | 导出 p12 时设置的密码                            |
| `APPLE_ID`                    | Apple ID 邮箱（公证用）                          |
| `APPLE_APP_SPECIFIC_PASSWORD` | appleid.apple.com 生成的 App 专用密码（公证用）  |
| `APPLE_TEAM_ID`               | Team ID（公证用）                                |

SDK 发布走 npm Trusted Publisher（OIDC），不需要 `NPM_TOKEN` 之类的 token secret。

中国大陆更新镜像可选配置 `COS_SECRET_ID` / `COS_SECRET_KEY`（腾讯云 COS 访问密钥）；缺失时跳过镜像上传，只发布 GitHub Release。

CI 在打包之后会验证签名身份（Developer ID Application）与 Gatekeeper 放行结果：公证凭据缺失或签名回退为 ad-hoc 时构建直接失败，避免发出无法静默更新的安装包。本地手动打包不注入公证凭据，因此只完成签名、不做公证。

点击全局栏「更新」可直接检查、下载并安装新版。应用内安装会重启 Titan，其他构建会打开系统安装包。默认自动更新，启动时在后台检查并下载新版。运行期间每小时后台检查一次，发现新版时高亮左栏「更新」。可在「关于与更新」切到手动更新；更新源默认是腾讯云 COS 镜像，可切到 GitHub Releases：中国大陆走 COS，海外走 GitHub。两个源都由 electron-updater 完成静默替换（macOS zip、Windows exe、Linux AppImage）；COS 镜像以 `data/latest.json` 定位版本目录，同目录提供 `latest*.yml` 与安装包，均为公有读，安装包另在 `data/latest/` 提供固定下载地址。Linux 以 deb / rpm 安装时不支持自更新。首次从 ad-hoc 版本升级需手动安装一次签名版。

### 7.5 技术栈

- [Electron 44](https://www.electronjs.org/)
- [electron-vite 6](https://electron-vite.org/)（构建）
- [electron-builder 26](https://www.electron.build/)（打包）
- [Vite 8](https://vite.dev/)
- [TypeScript 6](https://www.typescriptlang.org/)
- [oxlint](https://oxc.rs/) / [oxfmt](https://oxc.rs/)
