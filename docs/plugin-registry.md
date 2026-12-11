# 插件注册表

官方注册表是 [Work-Agent/PluginRegistry](https://github.com/Work-Agent/PluginRegistry)。它是一个独立仓库：插件作者在自己的仓库发布自包含 zip，注册表只保存发现信息与完整性校验值。应用启动不联网，打开插件面板或手动刷新时才读取注册表生成的 `index.json`。注册表同时发布 GitHub raw 与腾讯云 COS 镜像两个渠道，应用默认读 COS，可在插件面板切到 GitHub；显式刷新会带缓存穿透参数，避免分支 / 镜像缓存导致列表滞后。网络请求使用偏好设置里的代理（支持 socks5）。

## 分发渠道

| 渠道     | `index.json`                                                                                  | 条目 `source`       |
| -------- | --------------------------------------------------------------------------------------------- | ------------------- |
| GitHub   | `https://raw.githubusercontent.com/Work-Agent/PluginRegistry/main/index.json`                 | GitHub Releases zip |
| COS 镜像 | `https://esim-sdk-release-usa-1301618848.cos.accelerate.myqcloud.com/data/plugins/index.json` | 镜像内的 zip        |

两个渠道的 `index.json` 各自自洽：镜像版必须把 `source` 改写为镜像内地址，应用按条目地址直接下载，不做 URL 改写。COS 未发布目录时返回 403 / 404，应用提示切换到 GitHub。

## 镜像发布

镜像与应用安装包共用同一个桶（`esim-sdk-release-usa-1301618848`，`na-siliconvalley`），对象前缀 `data/plugins/`：

| 对象                                | 内容                                   |
| ----------------------------------- | -------------------------------------- |
| `data/plugins/index.json`           | 镜像渠道的注册表，条目 `source` 已改写 |
| `data/plugins/<id>/<version>/<zip>` | 插件包；key 带版本，内容不可变         |

`pnpm plugins:mirror` 读取 GitHub 注册表（`--registry` 可换成本地文件或自定义地址），逐条下载最新 zip、校验 `sha256`、上传；全部成功后才写 `index.json`，客户端不会看到指向缺失对象的条目。

| 参数 / 环境变量                    | 作用                                          |
| ---------------------------------- | --------------------------------------------- |
| `--dry-run`                        | 只下载校验并打印计划，不访问 COS              |
| `--force`                          | 已存在的对象也重新上传（默认按版本 key 跳过） |
| `--base <url>`                     | 覆盖镜像公网地址前缀（默认桶的全球加速域名）  |
| `COS_SECRET_ID` / `COS_SECRET_KEY` | 上传凭据；缺失时命令直接失败                  |
| `HTTPS_PROXY` / `HTTP_PROXY`       | 访问 GitHub 的代理，支持 socks5               |

注册表的 `index.yml` 在 `index.json` 更新后立即执行镜像（`mirror` job，仅在索引变化或手动 dispatch 时运行，用组织级 `COS_SECRET_ID` / `COS_SECRET_KEY`）。本仓库的 `.github/workflows/plugin-mirror.yml` 只保留手动触发，用于补传遗漏对象或修复镜像。注册表在独立仓库，插件发版后由注册表 CI 直接追上，与应用发版无关。

条目带 `readme`（Markdown 原始文件的 `https` 链接）时，脚本把内容上传到 `data/plugins/<id>/README.md` 并改写为镜像地址。README 不按版本划分，注册表修文档后下一次同步即生效；拉取失败时镜像索引省略该字段，详情页表现为「暂无说明」，而不是留一个需要代理才能打开的 GitHub 链接。README 内的相对图片路径在镜像渠道会失效，作者应使用绝对地址或把图片随插件包分发。

## 契约

```ts
interface Registry {
  schemaVersion: 1;
  entries: RegistryEntry[];
}

interface RegistryEntry {
  id: string;
  name: string;
  description: string;
  version: string;
  source: string;
  sha256: string;
  repo?: string;
  icon?: string;
  readme?: string;
  category?: string;
  tags?: string[];
  deprecated?: boolean;
  builtin?: boolean;
}
```

| 字段         | 约束                                                                      |
| ------------ | ------------------------------------------------------------------------- |
| `id`         | 小写字母 / 数字开头，只含 `a-z0-9._-`；必须与 zip 内 `workstudio.id` 一致 |
| `version`    | semver；必须与 zip 内 `package.json` 一致                                 |
| `source`     | `https` 的自包含 zip；本地回环允许 `http` 便于开发                        |
| `sha256`     | 64 位小写十六进制，固定具体产物                                           |
| `repo`       | 源码仓库，用于审计                                                        |
| `readme`     | Markdown 原文的 `https` 链接，≤256KB；应用打开详情时按需拉取              |
| `deprecated` | 不再推荐安装；应用隐藏入口，已安装实例不受影响                            |
| `builtin`    | 由注册表白名单注入；为 true 时随安装包分发，并在启动时播种到 `installed/` |

注册表仓库一个插件一个 `plugins/<id>.json`，CI 校验后生成确定性的 `index.json`；应用只读取 `index.json`，不直接访问单条文件。

## 应用侧

| 状态         | 行为                                                                    |
| ------------ | ----------------------------------------------------------------------- |
| 启动         | 只读本地缓存，不联网；渠道取自偏好，自定义地址延续上次写入的 URL        |
| 打开插件面板 | 无缓存立即刷新；有缓存时仍以缓存为准，手动刷新才联网                    |
| 切换渠道     | COS / GitHub 二选一，写入偏好并清空上一渠道的缓存                       |
| 刷新成功     | 覆盖缓存与 `fetchedAt`；条件请求命中 304 只更新时间                     |
| 刷新失败     | 保留上一份并标记 `stale`；无缓存则为空列表与可重试错误                  |
| 安装         | `catalog:<id>` 取条目 URL 与 sha256；下载后校验、解包、比对 manifest id |

- 缓存位于数据根的插件目录下，可随时丢弃；切换渠道会主动丢弃，避免跨渠道混用条目；
- 目录地址默认为 COS 镜像，测试或开发可用本地 HTTP 覆盖；
- 应用不自动更新插件：目录版本高于已安装版本时只显示「可更新」，内置插件同样适用；
- 注册表条目不写入安装记录，安装记录就是 `installed/<id>/package.json`；
- 内置插件 id 仅用于对应目录条目的更新与内置包恢复；
- 安装最终提交前，该插件的页面须全部关闭。用户先保存页面内容，再发起更新。

## 内置插件

`builtin` 不是条目字段，而是注册表白名单注入到 `index.json` 的结果。打包流程据此决定哪些插件随安装包分发：

```text
index.json 中 builtin: true
  ─► 打包脚本下载 source zip ─► 校验 sha256 ─► 解包到 out/plugins/<id>
  ─► 应用启动 ─► seedBuiltins 复制到数据根 plugins/installed/<id>
```

- 同步发生在打包阶段（`pnpm plugins:sync`，由 `package` / `make` / `release` 与 release workflow 调用），普通构建不联网；
- `out/plugins` 只由同步脚本写入（每次同步前清空）；`build` 与 `dev` 都不动它，所以本地要看到内置插件需先手动同步一次；
- 每个包仍按 sha256 固定，构建与运行时都不信任未校验的 zip；
- 播种只向前：包版本高于已安装版本时覆盖，同版或用户已装的更新版本保留，不降级；
- 内置插件缺失或损坏时，插件管理提供「恢复」，可离线使用应用自带的版本。目录有更高版本时提供「更新」；
- 内置插件不可卸载。恢复与更新保留 `plugins/data/<id>`。

## 注册表 CI

- 校验字段、id 与文件名一致、id 唯一、semver、https zip、sha256 格式；
- `readme` 只接受 `https` 的 Markdown 原文地址，单文件 ≤256KB，拒绝 HTML 页面；
- 合并前人工 review 新插件；已有插件只改版本 / 哈希时，`repo` 与 `source` 主机不变可自动合并；
- 合并后由 CI 生成 `index.json`，作者不手改；
- 定时任务下载 zip 校验 sha256，失败显式报错；
- 第一方插件仓在 release 流程中自动更新条目，避免每次发版手工提 PR。

## 安全边界

插件代码在主进程以完整权限运行。注册表是分发渠道，合并条目等于为来源背书：

- 不接受会变化的下载地址；
- 新插件必须有可审计的源码仓库；
- 下架时删除条目或标记 `deprecated`；
- 应用安装前提示风险，不在后台静默安装。
