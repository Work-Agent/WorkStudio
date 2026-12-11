# 架构设计

> Titan 是以文件为中心的桌面工作台。框架持有状态、授权与通讯；插件提供专用能力；业务 UI 与助手是同一套能力的两个入口。

## 一、总体设计

### 1.1 分层

| 层             | 职责                                             | 不负责                  |
| -------------- | ------------------------------------------------ | ----------------------- |
| 渲染层         | 系统页与内容页：只消费投影、发送意图             | 权威状态、进程能力      |
| preload bridge | 页面唯一出口：`subscribe` / `command` / `notify` | 业务语义、目标指定      |
| IPC 与分发     | origin 判定、路由、日志、订阅归属                | 业务逻辑、授权、locator |
| 三个模块       | DomainRegistry / AgentHarness / Browser          | 具体业务实现            |
| 插件实现层     | 引擎与页面：数据接口、命令实现、内容页与设置页   | 状态、授权、分发        |
| 数据层         | 工作区文件、网页缓存、外部来源                   | 解释、呈现、变更订阅    |

三个模块并列，边界由各自的输入决定：

- **DomainRegistry** 面向业务：System / Biz 两类 Domain 的注册、命令表、分发与订阅。
- **AgentHarness** 面向会话：模型、上下文、技能与工具面，工具最终都落到前两层的接口上。
- **Browser** 面向网页：导航策略、自动化、采集与快照，并持有 web 域。

### 1.2 总体结构

```text
┌─ 渲染层 ─────────────────────────────────────────────────────────┐
│ 系统页：shell · assistant · overlay · capture · welcome · settings │
│ 内容页：plugin://<id>/content · plugin://<id>/settings             │
│ 页面不持 Node / Electron，只有 window.workStudio                    │
└───────────────────────────────┬──────────────────────────────────┘
                                │ subscribe / command / notify
┌─ preload bridge ──────────────▼──────────────────────────────────┐
│ 唯一出口；地址 = domain/resource；页面不能指定目标                  │
└───────────────────────────────┬──────────────────────────────────┘
┌─ IPC 与分发 ──────────────────▼──────────────────────────────────┐
│ origin 判定 · 路由 · 订阅归属 · 请求日志                           │
└──────┬───────────────────┬──────────────────────┬────────────────┘
┌──────▼──────┐   ┌────────▼────────┐   ┌─────────▼───────────────┐
│ DomainRegistry │ │ AgentHarness    │   │ Browser                 │
│ System + Biz   │ │ context · tools │   │ policy · automation     │
│ 命令表 · 分发  │ │ skills · 会话   │   │ capture · web 域        │
└──────┬──────┘   └────────┬────────┘   └─────────┬───────────────┘
       └───────────────────┴──────────────────────┘
┌─ 插件实现层 ─────────────────────────────────────────────────────┐
│ 数据接口 ls / find / read / grep　命令实现 run　页面与设置         │
└───────────────────────────────┬──────────────────────────────────┘
┌─ 数据层 ──────────────────────▼──────────────────────────────────┐
│ 工作区文件 · 网页缓存 · 外部来源                                   │
└──────────────────────────────────────────────────────────────────┘
```

### 1.3 插件与框架的边界

框架持有状态、授权、生命周期与数据管道；插件只提供能力。跨这条边界只有五处：

| 闸口 | 契约                                               | 方向         |
| ---- | -------------------------------------------------- | ------------ |
| 登记 | `definePlugin` 的导出                              | 插件 → 框架  |
| 命令 | 命令描述：参数、摘要、退出码                       | 插件 → 框架  |
| 技能 | 技能目录                                           | 插件 → 框架  |
| 页面 | `plugin://<id>/content` · `plugin://<id>/settings` | 框架 → 插件  |
| 数据 | `ref` 与 locator                                   | 双向，按契约 |

插件不实现 ls 与 find 之外的基础设施：不做状态、不做订阅、不做权限判断、不碰其它插件的资源。

### 1.4 关键决策

| 决策     | 选择                                   | 理由                                       |
| -------- | -------------------------------------- | ------------------------------------------ |
| 状态归属 | 主进程唯一真相源                       | 渲染层只持投影，避免人机两套状态           |
| 通讯     | 一个 bridge，三个动词                  | 页面只认地址，不认通道；校验与日志只有一处 |
| 能力归属 | 页面按 `plugin://` 装载                | 插件不进主进程视图树，页面生命周期由框架管 |
| 数据读取 | 域适配器提供 `ls`/`find`/`read`/`grep` | 只有域知道怎么枚举与解析自己的资源         |
| 写入     | 只有命令                               | 两条入口共用一份实现，写路径唯一           |
| 定位     | locator 只编码身份                     | 写入不改变身份，不需要版本比对与失效重读   |
| 变更     | 域发变更，订阅者刷新                   | UI 更新走通知，不靠轮询与重读比对          |
| 命令描述 | 一份声明生成四条通道                   | UI、CLI、手册、命令表不会漂移              |
| 插件装载 | 静态进清单，动态进 ESM 导出            | 扫描期不执行插件代码                       |
| 插件页面 | 类型由声明生成                         | 页面拿到类型与校验，不手写第二份接口       |

## 二、作用域与生命周期

### 2.1 作用域

| 作用域    | 内容                                                       |
| --------- | ---------------------------------------------------------- |
| App       | 模型目录、凭证、插件安装、全局设置、工作区列表、系统视图   |
| Workspace | 资源森林、标签视图、布局现场、页面会话、会话记录、网页策略 |
| Session   | 模型上下文、消息、轮次、队列、技能激活                     |

切换语义：

- **工作区切换**：在主窗口加载或恢复目标工作区的资源、标签、助手与布局。应用运行期间，各工作区保留自己的视图和会话。
- **会话切换**：切换模型运行时，事件重新绑定，页面订阅不重建。
- **插件热卸载**：撤销其域与命令、关闭其页面、清理订阅与缓存。

### 2.2 状态归属

| 状态                     | 作用域    | 真相源         |
| ------------------------ | --------- | -------------- |
| 窗口 / 主题 / 布局现场   | 进程      | 窗口与场景资源 |
| 工作区注册表与当前工作区 | App       | 工作区注册表   |
| 模型 / 凭证 / 全局设定   | App       | 设置存储       |
| 资源森林 / 会话记录      | Workspace | 域持有         |
| 当前回复与任务           | Session   | 会话服务       |
| 设置页 / 更新 / 插件任务 | App       | 各自域持有     |

### 2.3 存储位置

| 内容         | 位置                 | 说明                                                              |
| ------------ | -------------------- | ----------------------------------------------------------------- |
| 运行档       | App 数据目录         | 安装包与开发运行各一份；数据根指针、Chromium 数据与日志随档位隔离 |
| 用户设置     | 数据根               | 只写自己的命名空间，未知字段保留                                  |
| 模型与凭证   | 数据根               | 与环境变量隔离                                                    |
| 工作区自描述 | 工作区目录           | 随工作区移动                                                      |
| 布局现场     | 工作区目录           | 窗口重建后恢复                                                    |
| 会话记录     | 工作区目录下的会话区 | 追加写，不重写历史                                                |
| 网页快照     | 工作区目录下的站点区 | 保存后才是资源                                                    |
| 快照缓存     | 数据根下的缓存区     | 不进工作区，可随时丢弃                                            |
| 插件与技能   | App 数据目录         | 安装、卸载以目录为单位                                            |
| 插件目录缓存 | 数据根下的缓存区     | 可随时丢弃，拉取失败回退上一份                                    |
| 插件数据     | 插件区的数据分区     | 按插件 id 分配；库、缓存、设置与密钥密文                          |
| 插件临时区   | 插件区的临时分区     | 导入复制件、导出与内联图片；卸载即删除                            |

### 2.4 插件的六个阶段

| 阶段       | 动作                                            | 失败后果       |
| ---------- | ----------------------------------------------- | -------------- |
| install    | 解析来源、下载、校验 sha256、解包、原子替换目录 | 恢复旧版本     |
| resolve    | 校验目录名、清单身份与入口                      | 拒绝装载       |
| activate   | 载入 ESM 入口，注册资源、命令、技能、页面       | 撤销已注册部分 |
| ready      | 域可路由、命令入表、页面可开                    | —              |
| deactivate | 撤销注册、关闭页面、清订阅                      | 保持旧状态可用 |
| uninstall  | deactivate 后删目录；配置按需清理               | —              |

插件在安装后统一激活；当前不提供按认领 / 命令 / 设置惰性激活，避免声明了却没有执行语义。

安装不写中心索引：`installed/<id>/package.json` 是唯一真相源，启动扫描目录；坏包保留为可卸载状态。可安装清单由独立注册表提供，应用只缓存 `index.json`，拉取失败回退上一份。

## 三、通讯

### 3.1 一个 bridge，三个动词

```ts
interface WorkStudioBridge {
  subscribe(domain: string, resource: string): Promise<unknown>;
  unsubscribe(domain: string, resource: string): void;
  command<T = unknown>(
    domain: string,
    resource: string,
    action: string,
    input?: unknown,
  ): Promise<CallResult<T>>;
  notify(
    domain: string,
    resource: string,
    action: string,
    value?: unknown,
  ): void;
  onUpdate(listener: (update: DomainUpdate) => void): () => void;
}
```

| 动词          | 用途        | 语义                                                            |
| ------------- | ----------- | --------------------------------------------------------------- |
| `subscribe`   | 订阅        | 先返回快照，后续 `patch` / `event` 由 `onUpdate` 推送；返回快照 |
| `unsubscribe` | 取消订阅    | 按 `(domain, resource)` 释放订阅                                |
| `command`     | 请求 / 响应 | 返回 `CallResult`，错误带码                                     |
| `notify`      | 单向通知    | 不返回；失败只记日志                                            |
| `onUpdate`    | 推送        | 接收 snapshot / patch / event 帧                                |

页面只能发 `(domain, resource, action)`，不能指定目标：`origin` 由主进程按发送方判定，页面无法冒充其它视图。

### 3.2 地址空间

| 地址                     | 谁订阅   | 载荷                                             |
| ------------------------ | -------- | ------------------------------------------------ |
| `shell/view/<id>`        | 视图自身 | 内容、主题、动作、模式；视图上报加载、脏态、导航 |
| `workspace/<wsId>/<ref>` | 资源面板 | 快照、增量、变更事件                             |
| `shell/<resource>`       | 壳层     | 窗口、对话框、通知、布局                         |
| `<domain>/<resource>`    | 任意视图 | 由域决定                                         |

工具面和页面共用同一地址空间：助手 `read` 一个 `ref` 与页面 `subscribe` 同一个 `ref`，指向同一份数据。

工作区寻址由发起方决定：页面用宿主注入的 `workspaceId`，主进程命令用 `ctx.origin.workspaceId`（视图来源按窗口登记，页面不能声明）。`workspace/registry` 的 `current` 只表示启动恢复与非窗口上下文（助手工具、服务命令）的默认工作区，不作为寻址来源——主窗口中的各工作区视图持有独立的身份，命令和订阅始终按来源工作区寻址。

### 3.3 三类例外

统一协议不覆盖三类通讯，它们各有物理通道：

| 场景                  | 通道               | 原因                             |
| --------------------- | ------------------ | -------------------------------- |
| 拖拽 / 缩放期间的指针 | 捕获层专用通道     | 每帧 60–120 次，需要先于业务消息 |
| 大二进制与流式输出    | 转移列表 / 分块流  | 一次传输与背压，不做逐条请求     |
| 进程内同步调用        | preload 内直接调用 | 不跨进程，进协议只会增加延迟     |

捕获层是拖拽期间的透明全窗视图：它把指针移动、抬起、取消报给主进程，主进程按屏幕光标计算布局预览；它没有业务状态，页面代码也不感知它。

### 3.4 失败语义

| 情形       | 返回                                        |
| ---------- | ------------------------------------------- |
| 地址不存在 | `{ ok: false, error: { code: 'unknown' } }` |
| 无权限     | `code: 'denied'`                            |
| 参数不合法 | `code: 'invalid'`                           |
| 目标不存在 | `code: 'not_found'`                         |
| 执行失败   | `code: 'failed'`                            |

命令行的退出码与上表一一对应：`0` 成功、`1` 失败、`2` 用法、`3` 未找到。

## 四、Domain、Registry 与分发

### 4.1 Domain 与 Resource

- **Domain** 是服务边界，按地址前缀区分，例如 `shell`、`workspace`、`agent`、`docx`。它像微服务一样拥有自己的资源、命令与不变量，不是“一个能力一个 Domain”。
- **Resource** 是 Domain 内可订阅、可寻址的聚合根或读模型，地址为 `<domain>/<resource>`。例如 `agent/skills`、`agent/<wsId>/sessions`、`shell/windows`。工作区作用域的资源必须带 `wsId`，例如 `workspace/<wsId>/resources`、`agent/<wsId>/sessions`。
- **Command** 是唯一的操作单位，地址为 `<domain>/<resource>/<action>`。

聚合根决定一致性与事务边界：命令只修改聚合根，`snapshot` / `patch` 是它的投影；跨 Domain 只引用资源地址或注入端口，不直接拿对方的对象。这样 `agent` 不需要认识 `plugin` 的内部，`plugin` 也不需要认识会话。

Agent 运行时分三层：**AgentApp** 是 App 级共享服务（模型运行时、凭证、设置存储、技能、扩展工厂）；**SessionAgents** 按 `(wsId, sessionKey)` 管理会话级 **SessionAgent**；每个 `SessionAgent` 持有一个按 cwd 绑定的 pi `AgentSessionRuntime`。同一工作区的多个会话各自持有 runtime，可以并行执行；不同工作区的会话互不阻塞，`agent/<wsId>/sessions` 是集合投影（当前会话、打开列表、任务），单个会话在 `agent/<wsId>/session/<sessionId>` 上寻址与命令。模型或凭证变更由 AgentApp 通知，统一重建所有会话。

`agent/prompts`、`agent/themes`、`agent/extensions` 是由 cwd 发现决定的 App 级投影，跟随当前工作区 runtime 的加载结果；工作区切换后由同一套资源重新投影，不单独按 wsId 拆分。

会话的消息与流式投影只在单个会话资源上：token 级更新推 `patch`（只含 `stream`），消息与集合投影只在轮次边界重建。这样一帧的体积与历史长度无关，长会话不会因为每个 token 重播整段历史把渲染层拖垮。

Resource 的三种消息：`snapshot`（首次全量）、`patch`（增量）、`event`（一次性事件）。

### 4.2 System Domain 划分

先按依赖关系收服务，再在每个服务内找聚合根：

```text
workspace ──→ shell
plugin ─────→ workspace
settings ───→ shell · workspace
browser ────→ shell · workspace
agent ──────→ workspace · plugin · browser
web ────────→ transport / cache（由 browser 模块承载）
```

箭头表示“依赖谁”，只表达启动顺序与调用方向；跨服务不注入对方对象，只通过资源地址、命令或端口。

| Domain（服务） | 聚合根 / 主要 resource                                                        | 读模型                                                                                                                                                                                                          |
| -------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shell`        | `windows` · `appearance`                                                      | `<wsId>/layout` · `<wsId>/views` · `<wsId>/view/<id>` · `<wsId>/dialogs` · `<wsId>/notices` · `pages` · `menu` · `interaction` · `native`                                                                       |
| `workspace`    | `registry`                                                                    | `<wsId>/resources` · `<wsId>/search` · `<wsId>/<ref>`                                                                                                                                                           |
| `plugin`       | `installed` · `task`                                                          | `catalog`                                                                                                                                                                                                       |
| `settings`     | `preferences` · `updates`                                                     | `pages` · `storage`                                                                                                                                                                                             |
| `browser`      | `policy`                                                                      | `<wsId>/tabs` · `<wsId>/automation` · `<wsId>/capture`                                                                                                                                                          |
| `web`          | `web`（快照资源）                                                             | —                                                                                                                                                                                                               |
| `agent`        | `skills` · `provider/<id>` · `provider/<id>/models` · `model/<provider>/<id>` | `<wsId>/sessions`（`current` / `active` / `items` / `task` / `opened` / `thinking` / `citations`） · `<wsId>/context` · `providers` · `models` · `modelsConfig` · `tools` · `prompts` · `themes` · `extensions` |

聚合根是一致性边界：例如 `agent/skills` 管激活与禁用，`agent/<wsId>/session/<sessionId>` 管单个会话的消息、轮次、队列和 thinking，`agent/<wsId>/sessions` 是集合投影与当前会话入口；`agent/provider/<id>` 管供应商配置与认证，`agent/model/<provider>/<id>` 管模型条目。`agent/tools`、`agent/prompts` 这类只读投影不承载命令，不强行做聚合根。`agent/<wsId>/sessions` 每个工作区一份：首次使用时按需创建该工作区的 pi runtime，未创建时给只读投影。模型、凭证、设置与技能是 App 级共享（AgentApp），会话与扩展上下文按工作区绑定。

供应商就是资源：`agent/providers` 是目录投影，`agent/provider/<id>` 承载配置与认证。认证分两类：OAuth 走 `login` / `logout`（授权页在应用内标签页打开，provider 302 回 `127.0.0.1` 的临时端口，主进程用 code 换 token 后写库）；API Key 只是配置（`configureApiKey`，不产生登录语义）。页面登录同理：`openLogin` 打开供应商声明的 `loginUrl` 并带上 `redirect_uri` + `state`，登录成功由供应商 302 回本机，主进程校验 `state` 后写库——凭证不经过任何页面。声明了 `loginUrl` 的供应商只有登录这一条路线：`configureApiKey` 对它们直接拒绝，目录也不列 `api_key`；这类账号入口在供应商列表置顶。视图用 `authTypes` 声明支持的路线，`authType` 表示当前生效的路线（`oauth` / `api_key` / `environment`）。模型挂在供应商下面：`agent/provider/<id>/models` 是该供应商的模型投影（目录模型 + 自定义模型），增删改命令只带 `modelId`，`providerId` 由地址段决定；`agent/models` 保留跨供应商的扁平目录。凭证只有一个落点：`CredentialStore.modify → AgentCredentials → vault.forProvider(<host>)`，写入方只有主进程（OAuth 回调 / 页面登录回调 / API Key 配置 / 插件声明的 `ctx.credentials`）。网页标签不注入任何 bridge，`commandDenialOf` 对网页视图一律拒绝；凭证值不进快照、命令返回值与日志。宿主预置 `simbalink` 供应商（`https://titan-token.simbalink.cn`）作为快捷登录入口：欢迎页与账号设置共用同一个登录命令；预置配置被删掉时登录命令按内置声明补回，账号入口不依赖用户手写配置。供应商的删除只是一次「清理误加的配置」：预置供应商（目录里 `preset`）不可删除，带凭证的供应商必须先退出登录或清除 API Key，`builtin` 的内置目录供应商本来就没有配置可删。全局栏在未登录时显示「登录」，已登录时显示「账号」，两种状态均进入账号设置。

System Domain 由模块持有，不读内容字节，也不出现在工具面里。模块只负责生命周期；Domain 才是服务边界，Resource 才是聚合根。例如 `skills` 是 `agent/skills`，不是独立的 `skills` Domain。

### 4.3 Biz Domain

Biz Domain 由插件持有，每个插件一个，地址前缀即插件标识。它必须提供：数据接口（`ls` / `find` / `read` / `grep`）与命令（`run`）。它可以没有页面，也可以只有设置页。

插件内容页通过 URL 拿到 `ref` 后，按工作区作用域订阅 `<domain>/<wsId>/<ref>`；`wsId` 由宿主注入到页面的 `workStudio.workspaceId`，插件页不自行推断当前工作区。

### 4.4 命令表

命令表是注册与分发的唯一依据。每条记录包含：所属域与资源、动作名、参数描述、摘要、退出码、实现归属。命令表同时被四个消费方使用：页面调用、命令行、助手手册、授权判断。

命令名冲突、资源重复认领、参数描述非法都会导致注册失败，不做静默覆盖。

### 4.5 分发

分发只做四件事：判定来源、查表、调用、记录。

| 输入            | 处理                              |
| --------------- | --------------------------------- |
| `origin` 不合法 | 拒绝，不进入域                    |
| 地址无对应条目  | 返回未知地址                      |
| 命中命令        | 调用实现，结果归约为 `CallResult` |
| 命中订阅        | 绑定订阅者，首次返回快照          |

分发不承载业务逻辑、不做授权判断、不解释 locator、不注入工具。

## 五、数据层与资源

### 5.1 数据层接口

域适配器提供四个读接口，框架只做路由：

```ts
interface OpenTarget {
  ref: string;
  locator?: Locator;
}

interface ResourceAdapter {
  ls(ref: string, opts?: ListOptions): Promise<Entry[]>;
  find(ref: string, query: string): Promise<Entry[]>;
  read(ref: string, opts?: ReadOptions): Promise<Item[]>;
  grep(ref: string, query: string): Promise<Item[]>;
  open?(ref: string, locator?: Locator): Promise<OpenTarget | null>;
}
```

- `ls` / `find` 描述结构，`read` / `grep` 描述内容；只提供内容的域可以省略前两个，由框架按工作区路径枚举。
- `Entry` 描述结构：名称、类型、大小、修改时间、`ref`。
- `Item` 描述内容：至少带 `locator`，其余字段由域定义。
- `open` 只把 `ref + locator` 解析成打开目标，不创建窗口；真正打开由宿主统一执行。省略时宿主按 `ref` 打开。
- 框架不校验 `Item` 的字段、不做统一文本化、不做分页切片；只限制条数并原样透传 `locator`。

枚举方式由域自己决定：文件系统按目录、压缩包按容器、邮件按账号。框架不持有目录状态，每次调用现枚举。

### 5.2 locator

locator 是**身份**，不是版本：

- 由读接口产出，形如 `docx:para:12`、`xlsx:cell:Q1!B2`；
- 写入不改变身份，因此不存在版本比对与失效重读；
- 目标不存在时返回 `not_found`，并附带所在容器，便于重新定位。

### 5.3 写路径

写入只有一条：命令。业务 UI 的写与助手的写走同一份实现，命令返回变更后的 locator（或受影响的范围）。

### 5.4 变更与 UI 刷新

```text
定位 → 命令 → 引擎写入同一份数据 → 域发变更 → 订阅者刷新
```

| 步骤 | 内容                                         |
| ---- | -------------------------------------------- |
| 定位 | locator 或工作区路径                         |
| 命令 | 页面 `invoke` 或助手 `bash`，同一实现        |
| 写入 | 域更新内存模型并落盘                         |
| 变更 | 域发出 `{ ref, kind: content \| structure }` |
| 刷新 | 内容页局部更新、资源面板重排、助手上下文失效 |

同一 `ref` 的所有订阅者收到同一条变更；没有二次读取，也没有基线校验。

### 5.5 web 域与快照

网页是唯一「来源地址与资源地址重合」的形态：

| 形态     | 地址                           | 归属           |
| -------- | ------------------------------ | -------------- |
| 实时网页 | `https://…`                    | 数据层外部来源 |
| 快照     | `work://studio/snapshot?url=…` | 只读投影       |
| 已保存   | 工作区站点目录下的文件         | 工作区资源     |

自动快照进缓存，保存后才是资源。快照引擎负责把 HTML 转成可读文本与标题结构。

## 六、命令与两条入口

### 6.1 命令描述

```ts
interface CommandDecl {
  summary: string;
  args: Record<string, ArgSpec>;
  run: (
    input: { ref: string } & Record<string, unknown>,
    ctx: PluginContext,
  ) => Promise<unknown>;
}

type ArgSpec =
  | {
      type: 'string' | 'number' | 'boolean';
      required?: boolean;
      default?: unknown;
    }
  | { type: 'locator'; scheme: string }
  | { enum: string[]; default?: string };
```

一份描述生成三条通道：

| 产物       | 消费方  | 形态                                           |
| ---------- | ------- | ---------------------------------------------- |
| 类型化操作 | 业务 UI | `invoke(domain, ref, action, input)`           |
| 子命令     | 助手    | `ws <domain>/<resource> <action> <ref> --at …` |
| 命令手册   | 技能    | 由摘要与参数生成的表格                         |
| 命令表条目 | 分发    | 地址、参数、退出码                             |

### 6.2 两条序列化

| 入口 | 序列化     | 解析者 |
| ---- | ---------- | ------ |
| 页面 | JSON 对象  | 框架   |
| 助手 | 命令行参数 | 框架   |

插件只实现 `run`，不解析命令行：参数解析、必填校验、退出码归一由框架完成。静态描述由构建工具从同一份 `definePlugin` 命令表生成，不手写、不另维护；宿主激活时校验静态描述与动态实现对齐，再把地址登记进命令表。页面 IPC 与助手 `bash` 因此共享同一个实现。

### 6.3 手册、技能与命令授权

命令手册由命令描述生成，技能文档只补充工作流与判断，不重复参数说明。清单只列技能目录，名称 / 描述由 `SKILL.md` frontmatter 定义；插件技能默认只进入目录，不进入上下文，选中后才按需注入。

技能是插件引擎命令的第一道门，也是唯一开关：插件命令只在插件至少一个技能被选中且未禁用时进入助手命令视图（`command_list` / `ws --help`）。没有技能的插件不贡献任何助手命令，即使命令声明了 `agent: true`。技能未激活时命令不可见、不可调用，也不会弹授权卡；重新选中技能后，此前批准的常驻授权恢复生效。

「选中」只有一个写入点（`applyActiveSkills`）：`agent/skills setActive` 与 `session.prompt` 随带的 `activeSkills` 都落到它上面，后者在这一轮 system prompt 构建前生效；`bash` 里用 `--names a,b` 传名字。空选中 = 没有任何插件技能生效，这是唯一语义（提问建议的注入、`ask.about.domain` 的兜底与命令闸门共用它）；清空只能由界面显式传 `[]`，缺参数的调用一律报错，避免把用户已勾选的技能静默清空。

默认值：用户还没亲手选过（`SkillsState.picked === false`）时，目录里的插件技能**全部选中**。系统提示里每个技能只占名字与一句描述，正文按需 `read`，所以全开的上下文成本很小；真正的门是命令闸门。用户取消勾选（含全部取消）之后，默认值不再覆盖他的选择，也不会在目录刷新、插件装卸时把勾又勾回去。

命令对助手的暴露分三态：

| `expose.agent` | 可见性                 | 执行                                      |
| -------------- | ---------------------- | ----------------------------------------- |
| `true`         | 技能激活后进入命令视图 | 免授权直接执行；`maxGrant` 收紧时仍需确认 |
| 未声明         | 技能激活后进入命令视图 | 执行时弹授权卡，用户批准后放行            |
| `false`        | 永不进入命令视图       | 拒绝，是插件命令唯一的「隐藏开关」        |

`maxGrant` 声明命令允许的最大授权范围，缺省 `always`：

| 范围      | 含义                 | 生效期                     |
| --------- | -------------------- | -------------------------- |
| `once`    | 仅当前这一次调用     | 绑定输入指纹，5 分钟内有效 |
| `session` | 本工作区本次应用运行 | 内存，退出应用即失效       |
| `always`  | 该命令始终允许       | 持久化到用户设置           |

范围按 `once < session < always` 比较；超出 `maxGrant` 的授权不生效。高危命令（如删除）在注册时声明 `maxGrant: 'once'`，每次执行都要重新确认。

可见性与可执行性分开：`command_list` 与 `ws --help` 只投影「技能已激活且不是 `agent: false`」的命令，不消费一次性授权；真正执行时才判断 `agent: true`、常驻授权与 `once`。因此未声明的默认命令也出现在 help 中，猜错地址仍直接返回候选、不弹卡；猜中合法命令则按该命令自己的授权规则走。

授权记录绑定命令签名（摘要、参数、暴露策略与 `maxGrant` 的哈希）和插件版本：插件升级或命令描述变化后，旧授权自动失效，需要重新确认。系统命令不在这套模型内：缺省开放、显式 `agentExposed: false` 才拒绝，没有技能门，也不弹授权卡。

于是「写」只有一条路：技能说清楚怎么做，`bash` 把命令落到插件引擎——纯文本走编辑器的保存命令，二进制格式（pptx / docx / xlsx）走各自的生成命令，宿主不为其增加写工具。

### 6.4 选项式提问（Ask Card）

提问是助手的能力，不是插件的能力：插件只声明契约（入参类型、必填、合法值域），不声明问法、不渲染卡片、不阻塞等待。人给出的答案作为**命令入参**回到插件，信息流是「人 → 助手 → 命令」。

**授权来自技能**：插件想让人参与选择，就要在 `SKILL.md` 写「提问建议」节（判断规则 / 必须确认 / 默认值 / 不要问），它是提问的唯一授权来源。宿主抽取该节原文注入上下文，不依赖内容的按需读取。缺失或空节都视为未授权：该插件域一律禁止提问，装载诊断为 warning，助手只能按默认值办事并说明所用默认值。不写不会挡住插件发布。

**何时不该问**：助手自行判断——能用取数面与命令手册查到的、用户这句话已经写明的、答案不改变命令入参的，都不问。提问只发生在「缺信息且不同取值会改变结果」时。

| 闸门                  | 规则                               |
| --------------------- | ---------------------------------- |
| 技能缺「提问建议」    | 该域禁问（含空节；fail-closed）    |
| 每次题数 / 每题选项数 | ≤ 4 / 2–6                          |
| 同会话待答卡          | 1（不排队、不覆盖）                |
| 同域连续被跳过        | 2 次后本轮不再问（改用技能默认值） |

**契约**：

```ts
export interface AskRequest {
  about?: { skill?: string; domain?: string }; // 闸门依据
  title?: string;
  questions: AskQuestion[]; // id / title / detail / options / multiple?
  skippable?: boolean; // 默认 true
  allowDelegate?: boolean; // 默认 true：显示「帮我决定」
  timeoutMs?: number; // 默认 10 分钟
}

export interface AskAnswer {
  status: 'answered' | 'skipped' | 'delegated' | 'cancelled' | 'timeout';
  answers: Array<{ questionId: string; values: string[]; custom?: string }>;
}
```

**位置**：卡片内嵌在对话流里，挂在发起它的那次 `ask` 调用之后——不是弹窗、不霸屏、不另开浮层。已结算的提问就地收成一行只读快照，可以继续往下滚对话。助手面板收起时卡片不可见，这一轮按超时或用户中止结算（不伪造答案）。

**结算**：跳过、委托、取消、超时都不伪造默认答案——只如实回报状态与已答题，缺答即缺答。委托表示「交回助手决定」，助手取技能「默认值」表并在回复里说明。卡片一次一张、结算幂等；用户停止回合、切换或关闭会话时按取消结算，工具必须有返回，不把回合挂死。

**留档**：提问是一次普通工具调用，题干与答案随会话记录保存；历史里以只读快照回看（问了什么、选了什么、是否跳过或委托），不需要额外状态。

### 6.5 命令授权卡

授权卡是宿主向人确认一次命令执行，与 Ask Card 语义不同：它不受技能「提问建议」闸门约束，也不能被模型伪造，因此授权卡有独立的待答闸门与卡片组件，不复用 Ask Card，也不复用 pi 扩展的模态对话框。

**位置**：授权卡挂在助手页输入区上方，只在助手页可见；已结算的卡不留在对话记录里。同一工作区同时最多一张待确认卡，新请求直接按拒绝返回（`permission-busy`），不排队、不覆盖。

**内容**：命令地址与摘要、插件名、已激活技能、参数摘要、授权范围与剩余时间。参数展示优先读 `ArgSpec.display`：`ref` 原样显示；`digest` 显示字符数与 sha256 前缀；`secret` 隐藏；其他超长字符串只显示长度与摘要。`refs` / `attachments` 按逗号或换行拆分，`once` 或破坏性命令展示全部目标（最多 20 个，超过直接拒绝），普通命令只显示前 5 个与总数。卡片只做文本渲染，不注入 HTML。

**选项**：按 `maxGrant` 从宽到窄给出，所有情况都有「拒绝」：

| `maxGrant` | 按钮                         |
| ---------- | ---------------------------- |
| `always`   | 仅这次 / 本次会话 / 始终允许 |
| `session`  | 仅这次 / 本次会话            |
| `once`     | 仅这次                       |

渲染层只能提交当前 `maxGrant` 允许的选项，主进程还要再校验一次；越权选项按无效拒绝，卡片保持待答。等待超过 10 分钟按拒绝结算；用户停止回合、关闭会话或窗口、技能取消勾选时，相关待确认卡按取消结算。

**结算**：批准后由主进程创建授权，再重新走命令表分发，不允许绕过命令表直接调用命令实现。重试前重新检查技能门与命令签名：等待期间技能被关闭、插件重载或签名变化时按拒绝处理，未执行的 `once` 立即撤销。重试只做一次；拒绝是该次调用的最终结果，模型不得自动重试或换参数绕过确认。`session.answerPermission` 只接受主助手页 view，并校验 view 的工作区与当前会话；`toolCallId` 只从 pending 记录读取，工具来源的快照不返回可应答的 id。

`once` 绑定 `sha256(命令地址 + 归一化输入)`：授权与重试必须使用同一份归一化后的输入。`always` 写入 `settings.json` 的 `workspaceStudio.commandGrants`，读取时做 schema 校验，损坏即视为无授权（fail-closed）。

**撤销**：设置页有独立的「命令授权」列表，显示范围、命令地址、工作区、插件版本与批准时间，支持单条撤销与全部撤销；撤销命令不向助手开放。插件卸载或重载时清理该插件的 `session` 授权；`always` 保留，签名不匹配时失效。

**审计**：`agent:permission` 结构化日志记录请求、批准、拒绝、超时、busy 与撤销，字段含工作区、会话、命令地址、请求范围与决定；不记录参数原文，日志写入失败不影响授权流程。

## 七、能力层

### 7.1 AgentHarness

三块职责：上下文（工作目录、打开的资源、当前选择）、工具面（取数与执行）、会话（模型、轮次、队列）。

### 7.2 工具面

基础工具只有下面这些，其余能力属于独立通道（浏览器工具、对话控制等）：

| 工具   | 取数路径                 | 约束                                                       |
| ------ | ------------------------ | ---------------------------------------------------------- |
| `ls`   | 传输层聚合的结构接口     | 只给结构与 `ref`，不给绝对路径                             |
| `find` | 同上，按名字过滤         | 结果有界                                                   |
| `read` | 适配器的内容接口         | 返回条目列表，每条带 locator                               |
| `grep` | 同上，按查询匹配         | 默认跨域，带预算                                           |
| `bash` | 命令表 `domain/resource` | 行式地址；技能门与授权卡；未列出的地址回同域可用命令，不猜 |
| `ask`  | 人（选项式提问）         | 内嵌在对话流；受技能「提问建议」与一次一卡限制             |

没有 `write` / `edit` / `command` / `command_list`：写与改落到命令表，而「有哪些命令、怎么调」由当前激活的技能说明。`open` 不是导航控制，而是「把这一页摆到人眼前」——助手与侧栏共用一个打开入口，这是两种交互之间唯一的连接点。

**同一份取数面，两条通道**：`ls` / `find` / `read` / `grep` 在 SDK 里是一个契约（`ResourceAccess`），助手工具、页面 `window.workStudio` 与插件上下文 `ctx.access` 实现的是同一份宿主实现——助手 `ls` 到的东西，页面与插件也 `ls` 到同样的东西。写同理：页面的 `command` 与助手的 `bash` 打到同一个命令地址，两条入口共享同一实现与同一授权。

**结构只有一套实现**：同一 `ref` 的认领适配器并发执行，结果按 `ref` 合并去重；单个来源失败不拖垮整层。页面资源树、插件资源组与取数面都走这份实现，因此可见性（隐藏项、构建产物、被资源地图遮蔽的同名文件）、去重与并发宽度只有一处定义——它们属于视图，不属于任何适配器。适配器只回答「这个 `ref` 下面有什么」。

### 7.3 Browser 模块

| 资源       | 职责                               |
| ---------- | ---------------------------------- |
| browser    | 打开、导航、执行脚本               |
| policy     | 白名单、分区、导航加固             |
| automation | 调试协议、注入脚本                 |
| capture    | 采集 → 快照文档                    |
| web（Biz） | 网页资源的读、检索、保存与快照缓存 |

## 八、插件 SDK

### 8.1 静态声明

清单只描述「框架不执行插件代码就需要知道的事」：

```jsonc
{
  "type": "module",
  "exports": { "./workstudio": "./engine.js" },
  "workstudio": {
    "id": "docx",
    "label": "Word 文档",
    "icon": "file-text",
    "claims": [{ "extensions": ["docx"], "priority": 10 }],
    "pages": { "content": "page/index.html" },
    "settings": { "schema": "settings.schema.json" },
    "skills": ["skills/docx"],
  },
}
```

| 字段       | 语义                                  | 必填       |
| ---------- | ------------------------------------- | ---------- |
| `id`       | 域前缀与页面 host                     | 是         |
| `label`    | 列表、标签与设置中的名称              | 否         |
| `icon`     | 名称旁使用的图标                      | 否         |
| `claims`   | 认领哪些文件；冲突按优先级            | 否         |
| `pages`    | 内容页与自渲染设置页                  | 内容页必填 |
| `settings` | 设置 schema；提供后由宿主渲染设置表单 | 否         |
| `skills`   | 技能目录列表；元数据在 SKILL.md       | 否         |

入口用标准 `exports` 子路径 `./workstudio` 声明，与导出的名字一致。命令描述与页面类型声明是固定构建产物，按约定位置读取，无需在清单里声明；`skills` 只列目录，技能名称、描述与工作流由 `SKILL.md` 自身的规范结构承载。`pages.settings` 与 `settings.schema` 二选一：插件要自渲染设置页时用前者，否则由宿主按 schema 渲染。

### 8.2 动态实现

```ts
// 入口文件
export const workstudio = definePlugin({
  resources: {
    docx: {
      ls: async (ref) => outline(ref), // 文档大纲
      read: async (ref) => [{ locator: 'docx:para:12', text: '…' }],
      grep: async (ref, q) => [{ locator: 'docx:para:12', snippet: '…' }],
    },
  },
  commands: {
    'docx.insert': {
      summary: '在指定段落插入文本',
      args: {
        at: { type: 'locator', scheme: 'docx' },
        text: { type: 'string' },
      },
      // 显式隐藏：技能激活后助手也看不到，授权卡不能放行。
      expose: { agent: false },
      run: async ({ ref, at, text }, ctx) => {
        await insert(ref, at, text);
        ctx.changed(ref, 'content');
        return { changed: at };
      },
    },
  },
  resourceGroups: [{ definition, source }],
  events: true,
  lifecycle: { activate, deactivate },
});
```

- 命令键是 `<domain>.<action>`，域必须等于插件 id；
- `resourceGroups` 提供资源组定义与来源（transport 树或自定义 provider），条目归属与刷新由宿主编排；
- `events: true` 创建 `<pluginId>/events` 事件资源，插件的后台任务与页面订阅共用它；
- `lifecycle.activate` 收到插件作用域，跨命令的运行时在此时创建，`deactivate` 后失效。

静态与动态的分界只有一条：**不执行代码就能知道的进清单，必须跑起来才有的进导出。**

### 8.3 构建拆分

一份源码在构建期被拆开：

| 产物         | 内容                   | 运行期读者 |
| ------------ | ---------------------- | ---------- |
| 引擎         | `run` 与数据接口的实现 | 激活后     |
| 命令描述     | 参数、摘要、退出码     | 扫描期     |
| 页面类型声明 | 页面的类型与参数形状   | 构建期     |
| 页面校验描述 | 运行期参数校验         | 页面加载后 |

### 8.4 页面 SDK 与类型

```ts
import '@work-studio/sdk/global';

const ref = new URLSearchParams(location.search).get('ref') ?? '';
await window.workStudio.subscribe('workspace', ref);
await window.workStudio.command('docx', 'docx', 'insert', { at, text });
```

- 类型来自页面类型声明，编译期检查；
- 参数在运行期按页面校验描述校验，早于引擎报错；
- 能力枚举、命令手册、授权单位出自同一份命令描述。

### 8.5 生命周期与管理层

```ts
interface DomainManager {
  register(pluginId: string, contribution: Contribution): Disposable;
  revoke(pluginId: string): void;
  resolve(addr: string): Target | null;
  dispatchCommand(call: CallContext): Promise<CallResult>;
  changed(ref: string, kind: 'content' | 'structure'): void;
}

interface PluginContext {
  fs: {
    read(ref: string): Promise<Uint8Array>;
    write(ref: string, bytes: Uint8Array): Promise<void>;
  };
  settings: { get<T>(): T; watch(cb: (next: T) => void): Disposable };
  credentials: PluginCredentials; // 只写不读，范围由清单声明
  changed(ref: string, kind: 'content' | 'structure'): void;
  log: {
    info(message: string): void;
    warn(message: string): void;
    error(message: string): void;
  };
}
```

`ctx` 里没有绝对路径、没有进程对象、没有窗口。插件能拿到的就是这几项。

密钥是 App 级的一个模块（密钥库），不属于任何单个功能：磁盘上一域一份 `secrets.bin`，用 Electron safeStorage 加密。域的入口只有三个工厂——`forPlugin(pluginId)`、`forProvider(host)` 与迁移用的 `forAgent()`；插件拿到的永远是 `forPlugin(自己)` 得到的作用域，API 里没有「指定别人的域」这种参数，跨域读写不可达（e2e 用两个插件写同名 key 验证互不可见、互不覆盖）。现有两类域：`plugin:<id>`（插件私有密钥）与 `provider:<host>`（每个供应商一份，用它的域名做 key，存 pi 的 `Credential`）；域名在 `forProvider` 里校验，取不到 host 时回落到 providerId，不会写进别人的域。pi 的凭据存储由 `agent` 域实现，不再读写明文 `auth.json`（旧文件启动时一次性导入后改名留档）。

跨命令的运行时放在激活期注入的作用域里，它不随单次命令创建：

```ts
interface PluginScope {
  pluginId: string;
  dataDir: string; // 插件私有数据目录
  tempDir: string; // 插件私有临时区
  settings: PluginScopeSettings;
  secrets: PluginSecrets;
  credentials: PluginCredentials;
  events: PluginEvents;
  files: PluginFiles;
  pages: PluginPages;
  log: Log;
}
```

| 能力        | 语义                                                                           |
| ----------- | ------------------------------------------------------------------------------ |
| settings    | 按键同步读写，写入落盘并发布插件设置变更                                       |
| secrets     | 插件私有密钥域 `plugin:<id>`；safeStorage 加密落盘，后端不可用时拒绝           |
| credentials | 把授权页拿到的凭证交给宿主；只写不读，只对清单 `credentials` 声明的供应商生效  |
| events      | 向 `<pluginId>/events` 发布事件，不携带正文、凭证或路径                        |
| files       | 解析页面导入的 `in:` token 与另存为签发的 `save:` token                        |
| pages       | 打开插件自己的页面入口；目标插件由宿主固定为调用方，参数只含入口、ref 与 query |
| dataDir     | 库、缓存、设置与密钥密文的家；卸载时整目录删除                                 |
| tempDir     | 导入复制件、导出附件与内联图片；与数据目录分开、随插件清理                     |

作用域里没有任意文件系统、进程或窗口控制；插件访问外部文件只能经 token。`pages.open` 只接受 `content` / `settings` 两个自身入口，资源页的 ref 必须由本插件认领，地址、标签与窗口由宿主决定；页面已打开时只激活标签，不重置页面状态。`deactivate` 之后作用域与其中服务一并失效，插件必须在此之前停掉后台任务。

页面侧不提供 `createPage` 封装：唯一的页面入口是 `@work-studio/sdk/global` 的 `window.workStudio`，页面自己订阅投影、发送命令。

### 8.6 页面能力边界

插件页面是受限页面；能力按发送方身份判定，页面无法自称是别的插件或视图。

| 面           | 规则                                                                                                       |
| ------------ | ---------------------------------------------------------------------------------------------------------- |
| 命令         | 只能调本插件域命令；跨域命令与系统敏感命令由宿主鉴权，拒绝返回 `denied`                                    |
| 系统命令例外 | 仅 `shell/native/saveFile`、`shell/native/openExternal` 与本窗口 `workspace/<wsId>/resources` 的 `open`    |
| 订阅         | 本插件域与 `shell/appearance`；其余地址拒绝                                                                |
| 外部文件读   | 页面用 `workStudio.fileToken(file)` 导入复制件，得到不透明 `in:` token，绝对路径不下发                     |
| 另存为       | `saveFile` 对插件来源签发短期 `save:` token；插件写盘后页面只拿到保存结果                                  |
| 密钥         | 只有插件逻辑层能读明文；页面没有密钥读取命令                                                               |
| 授权凭证     | 网页标签只注入 `window.workStudioAuth.complete`（只写不读）；已存凭证不会回到任何页面                      |
| 助手         | 插件命令受技能门、暴露策略与用户授权约束；内容由资源适配器按需读取，只返回文本与元数据                     |
| 导航         | 只能留在同插件 `plugin://` 页面；外链交给系统浏览器（仅 http/https），OAuth 授权页由宿主在应用内标签页打开 |

### 8.7 兼容

URA 与 v1 入口一起退役：`exports['./ura']` 不再装载。插件必须使用 `definePlugin` + `ResourceAdapter` + 命令；旧包不能直接安装。

## 九、页面、地址与渲染

### 9.1 scheme

只有两个 scheme 承担信任边界：

| scheme      | host     | 用途                                 |
| ----------- | -------- | ------------------------------------ |
| `work://`   | `studio` | 系统页：壳层、助手、捕获、欢迎、设置 |
| `plugin://` | 插件标识 | 插件页：内容与设置                   |

网页是内建 scheme，不注册；`file://` 只作为资源引用出现，不作为页面地址。

### 9.2 页面注册与协议处理

- scheme 在进程启动、就绪之前注册一次，声明为标准、安全、可抓取；
- 每个会话注册协议处理器：`work://` 走固定路由表，`plugin://` 走插件表加路径白名单；
- host 不注册：页面注册表是一张映射，安装插件加一条，卸载删一条并清理其来源下的存储；
- 未知 host 或非法路径返回统一错误页，不退化成读磁盘。

### 9.3 地址与操作展示

本地文档的标签显示文件名，悬停时显示工作区相对路径，文档操作在标签栏右端。网页、设置与其他应用页面保留独立的地址工具栏。

| 页面     | 内部地址                      | 显示                 |
| -------- | ----------------------------- | -------------------- |
| 内置设置 | `work://studio/settings/…`    | 设置 · 卡片名        |
| 插件设置 | `plugin://docx/settings`      | 插件名 · 设置        |
| 文档     | `plugin://docx/content?ref=…` | 文件名与相对路径提示 |
| 网页     | `https://…`                   | 域名与路径           |
| 邮件     | `plugin://mail/content?ref=…` | 邮件 · 主题          |

地址工具栏只在适用页面占用布局高度。当前标签切换时，标签栏和原生内容视图使用同一份布局快照。

### 9.4 视图与标签

| 层       | 职责                                     |
| -------- | ---------------------------------------- |
| 系统视图 | 壳层、助手、浮层、捕获层；位置由布局计算 |
| 内容标签 | 打开的资源；页面由插件提供，宿主是框架   |

标签语义：打开、切换、固定；关闭标签只影响页面，不影响资源。内容页在窗口内以受限页面运行，滚动条、主题与快捷键由框架注入。

标签身份是**归一后的资源地址**，不是调用方给的字符串：同一个文件无论用裸 UTF-8 还是百分号编码写法打开，都落到同一个标签；页面 URL 也不再被当作身份。集合里始终只有一个 `active`，关闭当前标签时接右邻、其次左邻，标签全关才回到欢迎页——切换与关闭不会因为集合顺序意外跳到欢迎页。关闭标签同时释放它打开的资源地址（`closeRef`），资源订阅不会随打开的页面积累。

### 9.5 资源森林与插件注册表

文件列表和插件列表是两套独立资源，机制不同，但共用 `ResourceNode` / `ResourceGroup` 的展示与 action 契约。

**文件列表**（`workspace/<wsId>/resources`）是资源森林：

- 每个分组是一棵树，整个侧栏是森林；
- 文档组由 transport 枚举本地文件生成 `ResourceNode` 树；插件可以贡献 `transport` 树或自定义 provider 树；
- 分组可以声明 `deps`，来源变化时只重算受影响的组；
- 目录可懒加载：节点带 `hasChildren` 时，展开走资源的 `children` 命令；
- 插件资源组的所有者是插件 id，停用或卸载时撤销该插件的全部分组。

**插件注册表**（`plugin/registry`）是 App 级平铺列表：

- 不携带 `wsId`，与工作区切换无关；
- 快照给出已安装与可安装条目、目录状态与当前任务；
- 安装、卸载、重载、刷新、手动安装、取消都走该资源的显式命令；
- 插件 settings 页是已安装插件的 home；宿主不在插件页内嵌安装/卸载按钮，管理动作由注册表列表提供。

两套资源都只输出展示与 action 契约，渲染层不直接调用 `plugin/*` 或文件系统命令。

## 十、约束与验收

### 10.1 依赖与边界

| 约束                         | 说明                                    |
| ---------------------------- | --------------------------------------- |
| 渲染层不依赖 Node / Electron | 只有 bridge；页面不能发裸 IPC           |
| 插件不进渲染层视图树         | 页面按 `plugin://` 装载，生命周期归框架 |
| 域之间不直接引用             | 跨域走注册表或端口注入                  |
| 主进程内模块间不用 IPC       | 跨进程才走 IPC                          |
| 工具面不提供写与改           | 写与改只有命令                          |
| 框架不解释内容               | 解析与呈现属于域                        |

### 10.2 失败与降级

| 情形         | 处理                                   |
| ------------ | -------------------------------------- |
| 插件装载失败 | 记录诊断，其它插件继续；其地址不可路由 |
| 命令失败     | 返回结构化错误，页面按码处理           |
| 目标不存在   | `not_found`，不静默错位                |
| 外部修改     | 域收到变化后发变更，页面提示或重新读取 |
| 网页不可达   | 保留缓存快照，标记只读                 |
| 会话中断     | 任务状态落盘，重开后可恢复             |
| 页面已销毁   | 只投递给活着的帧，订阅随发送方回收     |
| 渲染进程崩溃 | 限次自动重载；连续崩溃停手只留日志     |

### 10.3 不变量

1. 状态只有一个真相源：主进程。
2. 页面只能发 `(domain, resource, action)`，不能指定目标。
3. 写入只有一条路径：命令。
4. locator 只编码身份，不编码版本。
5. 读接口的条目必须带 locator。
6. 插件代码只在两处运行：激活后的入口与受限页面。
7. 命令描述只有一份，四条通道由它生成。
8. 插件的设置与数据不在页面存储里。
9. 插件页面只持有不透明文件 token，绝对路径不出主进程。
10. 插件命令受技能门、暴露策略与用户授权约束；内容经资源适配器只读输出。

### 10.4 验收

| 场景           | 通过标准                                             |
| -------------- | ---------------------------------------------------- |
| 打开并编辑文档 | 读、改、保存、外部变更提示都成立，两条入口结果一致   |
| 助手检索与写入 | 检索结果带 locator，写入后页面自动刷新，无需重读     |
| 插件安装与卸载 | 页面可开可关，卸载后地址不可路由、包目录删除         |
| 设置变更       | 立即生效，重启后保持，未知字段不被覆盖               |
| 插件页面类型   | 编译期类型正确，运行期非法参数被拒绝                 |
| 插件页面隔离   | 越权命令返回 `denied`，页面拿不到绝对路径            |
| 插件资源组刷新 | 事件到达只重算依赖分组，与系统资源组同流程           |
| 工作区切换     | 同一窗口加载或恢复目标工作区的资料、标签、布局与会话 |
| 网页快照       | 自动快照进缓存，保存后成为工作区资源                 |
