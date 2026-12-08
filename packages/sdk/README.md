# @work-studio/sdk

WorkStudio 插件 SDK。插件在独立仓库开发，通过 npm 安装本包，与宿主共用同一份契约。

## 安装

```bash
pnpm add @work-studio/sdk
```

### 版本策略

- SDK 版本跟随 WorkStudio release：**只在该 SDK 最后一次变化的那次 release 发布**；
- 没有变化的 release 不发布 SDK，所以版本会跳号；
- 预发布 tag（`-beta` / `-rc`）不发布 SDK；
- 插件应锁定当前验证过的版本（例如 `@work-studio/sdk@0.3.3`），不要假设每个 app release 都有对应的 SDK 版本；
- 宿主 app 的 release notes 会标注它对应的 SDK 版本；
- 1.0 之前不承诺独立 semver；SDK 兼容性以 WorkStudio 实际支持的契约为准。

公共入口导出 `definePlugin` / `locator`、`window.workStudio` 的 `WorkStudioBridge` 类型，以及插件契约类型（`ResourceAdapter` / `PluginContext` 等）。
页面只使用 `import '@work-studio/sdk/global'`，直接调用 `window.workStudio`；不再提供 `createPage` 页面封装。

## 1. 静态清单（package.json）

```jsonc
{
  "name": "@acme/plugin-docx",
  "version": "1.0.0",
  "type": "module",
  "exports": { "./workstudio": "./dist/engine.js" },
  "workstudio": {
    "id": "docx",
    "label": "Word 文档",
    "pages": { "content": "dist/page/index.html" },
    "claims": [{ "extensions": ["docx"], "priority": 10 }],
    "skills": ["dist/skills/docx"],
  },
}
```

> 清单字段规范写法是 `workstudio`（全小写）；`workStudio` 是 preload 注入的全局对象。构建工具兼容 `workStudio` 别名，但建议统一用 `workstudio`。

## 2. 动态引擎

```ts
import { definePlugin, locator } from '@work-studio/sdk';

export const workstudio = definePlugin({
  resources: {
    docx: {
      read: async (ref) => [{ locator: 'docx:para:12', text: '…' }],
      grep: async (ref, query) => [{ locator: 'docx:para:12', snippet: '…' }],
    },
  },
  commands: {
    'docx.insert': {
      summary: '在指定段落插入文本',
      args: {
        at: locator('docx:para'),
        text: { type: 'string', required: true },
      },
      run: async ({ ref, at, text }, ctx) => {
        // 写入由命令实现；完成后通知同一 ref 的订阅者
        ctx.changed(ref, 'content');
        return { changed: at };
      },
    },
  },
  lifecycle: { activate, deactivate },
});
```

## 3. 命令与技能

命令只有一份实现：`definePlugin({ commands })` 是运行期事实源；`workstudio-plugin` 从它生成 `commands.json` / `api.json` / `api.d.ts`。宿主激活时读取 `commands.json`，校验静态描述与动态实现完全对齐，再把同一个命令地址登记到 `DomainRegistry`。

因此同一命令天然同时具备两条调用路径：

| 调用方     | 入口                                                    |
| ---------- | ------------------------------------------------------- |
| 页面 / IPC | `window.workStudio.command(...)`                        |
| Agent 工具 | `command` / `bash` → `DomainRegistry.dispatchCommand()` |

`skills` 只列技能目录（相对插件根），不写名称、描述或命令；这些都在 `SKILL.md` 的 frontmatter / 正文里。插件技能默认不进入模型上下文，`agent/skills` 的 `setActive` 选中后才按需注入，适合命令很多、需要把说明拆成技能包的插件。构建时会校验目录、`SKILL.md` 与 frontmatter。

### 助手暴露与授权

`expose` 决定命令对助手（Agent）的暴露方式。技能是前置门：插件至少一个技能被选中且未禁用前，所有插件命令都不可见、不可执行；没有技能的插件不贡献任何助手命令。

| `expose.agent` | 含义                                            |
| -------------- | ----------------------------------------------- |
| `true`         | 技能激活后免授权执行；`maxGrant` 收紧时仍需确认 |
| 未声明         | 技能激活后出现在 `ws --help`，执行时弹授权卡    |
| `false`        | 永不暴露，授权卡也无法放行                      |

`maxGrant` 是命令级授权上限，缺省 `always`：

| 范围      | 含义                                       |
| --------- | ------------------------------------------ |
| `once`    | 每次执行都确认；绑定本次输入，5 分钟内有效 |
| `session` | 本工作区本次应用运行内复用                 |
| `always`  | 可被用户持久授权                           |

删除、覆盖类命令建议声明 `maxGrant: 'once'`：

```ts
commands: {
  'mail.delete': {
    summary: '删除邮件',
    args: { refs: { type: 'string', required: true } },
    expose: { agent: true, maxGrant: 'once' },
    run: async ({ refs }) => {
      // ...
    },
  },
}
```

`expose` 只存在于动态实现，不写进 `commands.json`；构建工具会对「无技能却声明 `agent: true`」与「`agent: false` 同时声明 `maxGrant`」给出 warning。授权记录绑定命令签名与插件版本，修改摘要、参数或暴露策略后旧授权自动失效。

### 提问建议（要提问就必须写）

`SKILL.md` 正文的 `## 提问建议` 节是 Agent 可以向你提问的唯一授权来源。不写不会挡住插件发布，但宿主按 fail-closed 处理：该插件域禁止提问（装载诊断为 warning），Agent 只能按默认值办事——想让人参与选择，就写这一节；空节等同没写。

固定四小节，照抄填空：

```md
## 提问建议

### 1. 判断规则

- 用户这句话已经明确了这些参数时，不要提问，直接执行。
- 只有下面「必须确认」表里的信息缺失、且不同取值会改变命令结果时才提问。
- 一次任务最多一张提问卡，一张卡最多 4 题，每题 2–6 个选项。
- 用户「跳过」或「帮我决定」= 采用「默认值」表里的取值，并在回复里说明。

### 2. 必须确认

| 何时问           | 题干             | 选项（value → 展示 → 说明）                                               | 缺失时的后果     |
| ---------------- | ---------------- | ------------------------------------------------------------------------- | ---------------- |
| 用户没说文档用途 | 这份文档给谁看？ | `internal` → 内部汇报 → 用词简洁 · `client` → 客户方案 → 需背景与价值论证 | 版式与篇幅不匹配 |

### 3. 默认值（用户跳过 / 没提及时用）

| 入参    | 默认值    | 理由                     |
| ------- | --------- | ------------------------ |
| `theme` | `minimal` | 与工作区已有文档风格一致 |

### 4. 不要问

- 文件名、保存位置：从工作区与用户这句话推断。
- 参数怎么调：`ws --help` 与命令描述里已有。
```

约定：选项的 `value` 用命令入参的真实取值（不要写展示文案）；「必须确认」只写确实会让命令结果不同的信息。宿主不解释这些文字，它只负责把这节原文交给 Agent。

## 4. 页面

```ts
import '@work-studio/sdk/global';

const ref = new URLSearchParams(location.search).get('ref') ?? '';
await window.workStudio.subscribe('workspace', ref);
await window.workStudio.command('docx', 'docx', 'insert', {
  at,
  text,
});
```

页面入口只有 `@work-studio/sdk/global`。资源订阅、设置订阅和保存都直接用 `window.workStudio` 的 `subscribe / command / onUpdate`。

地址约定由 SDK 生成，页面不能指定目标：

| 能力            | 地址                         |
| --------------- | ---------------------------- |
| 资源快照 / 变更 | `workspace/<ref>`            |
| 命令            | `<domain>/<domain>` + action |
| 设置            | `<domain>/settings`          |

## 5. 全局 bridge

页面入口只需要全局类型声明：

```ts
import '@work-studio/sdk/global';

const off = window.workStudio.onUpdate((update) => {
  if (update.domain === 'workspace' && update.resource === 'file:///demo.md') {
    console.log(update);
  }
});
const snapshot = await window.workStudio.subscribe(
  'workspace',
  'file:///demo.md',
);
await window.workStudio.command('shell', 'windows', 'focus', { id: 'main' });
off();
window.workStudio.unsubscribe('workspace', 'file:///demo.md');
```

## 6. 与架构图看板的对应

| 看板                          | SDK / 宿主位置                                                                                    |
| ----------------------------- | ------------------------------------------------------------------------------------------------- |
| ① package.json 静态声明       | `WorkStudioManifest` + 本 README                                                                  |
| ② engine.js 的 `definePlugin` | `@work-studio/sdk` 根入口                                                                         |
| ③ 构建拆分                    | `workstudio-plugin` → `commands.json` / `api.json` / `api.d.ts`；`engine.js` 由插件自己的构建产出 |
| ④ 两条入口，一份实现          | 命令表：页面 `window.workStudio.command` / 助手 `command` / `bash`；宿主统一分发                  |
| ⑤ 数据接口                    | `ResourceAdapter`（`@work-studio/sdk`）                                                           |
| ⑥ 条目与 locator              | `Item` / `locator`                                                                                |
| ⑦ 路由归属                    | 宿主 `TransportRouter`：ref → 域 → adapter                                                        |
| ⑧ 生命周期                    | 宿主 `DomainRegistry` + `PluginLifecycle`                                                         |
| ⑨ 页面入口                    | `@work-studio/sdk/global` 的 `window.workStudio`                                                  |
| ⑩ 上下文                      | `PluginContext` 类型                                                                              |
| ⑪ 清单规则                    | `WorkStudioManifest` + `buildPlugin` 校验                                                         |

## 7. 模型供应商 OAuth

模型供应商是 agent 域的资源，插件页不需要也不应该接触 `auth.json`：

| 地址                  | 形态                   |
| --------------------- | ---------------------- |
| `agent/providers`     | 供应商目录投影         |
| `agent/provider/<id>` | 单个供应商的配置与认证 |

凭证由主进程持有，页面不参与：

- 大厂 OAuth：`agent/provider/<id>.login` 打开授权页，provider 回调本机回环，主进程换 token 后写入密钥库；
- 自有服务：`agent/providers.openLogin` 打开供应商声明的 `loginUrl`（带 `redirect_uri` + `state`），登录成功后 302 回本机，主进程校验后写入；
- 设置页的 API Key 走 `agent/provider/<id>.configureApiKey`；
- 插件写凭证走 `ctx.credentials.write`（清单 `credentials` 声明范围）。

网页标签不注入 `window.workStudio`，也没有任何凭证命令；供应商快照只返回 `ProviderInfoView`（是否已配置、认证来源等）。

## 8. 构建

```bash
# engine.js 由插件自己的构建（Vite / tsc）产出；本命令只抽取静态部分
pnpm workstudio-plugin .
```

产物与清单字段对应：

| 产物            | 内容                           | 读者                 |
| --------------- | ------------------------------ | -------------------- |
| `engine.js`     | `run` 与数据接口               | 宿主激活后           |
| `commands.json` | 参数、摘要、退出码（构建产物） | 宿主激活时校验并合并 |
| `api.json`      | 运行期参数校验                 | 页面加载后           |
| `api.d.ts`      | 页面类型                       | 页面编译期           |
