# 发布流程

## 版本规则

- 应用版本以根 `package.json` 的 `version` 为准：发版前先 bump 它，tag `vX.Y.Z`
  必须与之一致，`verify` 阶段校验，不一致直接失败。
- 打包时 workflow 仍用 `extraMetadata.version` 把 tag 覆盖进产物，作为校验被绕过时的
  兜底；两者在正常情况下取值相同。
- SDK 版本在 `packages/sdk/package.json`，独立于应用版本，是否发布由它和 npm `latest` 的比较结果决定。
- SDK 只在有变化时 bump 并发布；没变化的 release 跳过 npm，因此 SDK 版本会跳号。
- 预发布 tag（`-beta` / `-rc`）不发布 SDK。

示例：

| Release         | SDK 变化 | `packages/sdk` 版本 | npm          |
| --------------- | -------- | ------------------- | ------------ |
| `v0.3.3`        | 有       | `0.1.1`             | 发布 `0.1.1` |
| `v0.3.4`        | 无       | `0.1.1`             | 跳过         |
| `v0.3.5`        | 有       | `0.1.2`             | 发布 `0.1.2` |
| `v0.4.0-beta.1` | 有       | `0.2.0`             | 跳过         |
| `v0.4.0`        | 有       | `0.2.1`             | 发布 `0.2.1` |

## 发版步骤

1. 本地跑 `pnpm verify` 和 `pnpm test:e2e`。
2. 如果本次 SDK 有变化，bump `packages/sdk/package.json` 版本（patch 或 minor 即可，不必与应用版本相同）；没有变化则不要动。
3. 把根 `package.json` 的 `version` 改成与 tag 相同的 `X.Y.Z`，提交后打 tag `vX.Y.Z` 并推送。
4. GitHub Actions：
   - `verify`：运行 `scripts/release-sdk.mjs`、typecheck / lint / build；
   - `sdk`：按判定发布 npm，并把 tarball 挂到 draft Release；
   - `build`：三平台打包（包内版本取 tag）并上传安装包；
   - `publish`：等 `build` 和 `sdk` 都成功后再公开 Release，并在 release notes 里标注 SDK 版本。
5. 如果 `sdk` 失败，Release 保持 draft；修复后重跑对应 tag 的 workflow。

## 腾讯云 COS 镜像

客户端默认使用 COS 镜像，可在设置页切到 GitHub（海外网络）。

镜像由仓库变量 `COS_MIRROR` 控制。三个平台各起一个 job：各自一台 runner、各自出口 IP，单 job 只推约三分之一的字节；平台内逐个文件上传，脚本用 4MB 分片、4 路并发。单请求超时 120 秒，5 分钟无进展由看门狗结束进程；某个平台失败后换新进程重试 3 次，SDK 复用 UploadId 缓存只补未完成分片。三平台都成功后由单独的 manifest job 汇总清单并刷新固定下载地址。

桶在美西（`na-siliconvalley`），与 GitHub runner 同区域：上传走默认域名，是同区域短链路；客户端与文档里的下载地址走该桶的全球加速域名（`cos.accelerate.myqcloud.com`），国内用户由就近 POP 经腾讯骨干回源。上传和下载因此各自使用各自的最优路径。需要时三选一：

- 把仓库变量 `COS_MIRROR` 设为 `true` 后重跑该 tag 的 workflow；
- 在 Actions 里手动运行 `Release` workflow 并填写 tag，只跑镜像、不重新构建；
- 或用下面的手动命令在本地补发（国内网络上传更快）。

- bucket `esim-sdk-release-usa-1301618848`，region `na-siliconvalley`，对象前缀 `data/`；
- 对象以公有读写入，客户端无需签名即可下载；
- 布局：

| 对象                                | 内容                                                                        |
| ----------------------------------- | --------------------------------------------------------------------------- |
| `data/latest.json`                  | 最新版本清单：`version` / `tag` / `assets[<platform>-<arch>]` / `downloads` |
| `data/<tag>/<安装包>`               | 该版本安装包（mac zip + dmg、win exe、linux AppImage + deb + rpm）          |
| `data/<tag>/latest*.yml`            | electron-updater feed，客户端据此下载并静默替换                             |
| `data/<tag>/assets-<platform>.json` | 各平台构建 job 写入的片段，供清单汇总                                       |
| `data/latest/<安装包>`              | 安装包的固定地址，随发版覆盖，供首次下载引用                                |

仓库需要配置 Actions secrets `COS_SECRET_ID`、`COS_SECRET_KEY`；缺失时 workflow 跳过镜像上传，只发布 GitHub Release。

feed 与安装包同时进镜像，客户端切到 COS 后与 GitHub 源一样由 electron-updater 完成「重启并安装」；macOS 的静默替换使用 zip（Squirrel 只认 zip），dmg 与 linux 的 deb / rpm 供首次手动安装，同样进镜像。`manifest` 汇总清单后会把安装包复制到 `data/latest/`，README 的下载表因此不需要随版本修改。

手动补发或重跑：

```bash
export COS_SECRET_ID=...
export COS_SECRET_KEY=...
node scripts/cos-release.mjs upload --tag v0.3.5 --platform mac --files dist/*.zip dist/*.dmg dist/latest-mac.yml
node scripts/cos-release.mjs upload --tag v0.3.5 --platform win --files dist/*.exe dist/latest.yml
node scripts/cos-release.mjs upload --tag v0.3.5 --platform linux --files dist/*.AppImage dist/*.deb dist/*.rpm dist/latest-linux.yml
node scripts/cos-release.mjs manifest --tag v0.3.5
```

## 钉钉发布通知

正式版公开后自动发到 WorkStudio 发布群。开启 COS 镜像时，通知会等更新清单和安装包公开可下载，再发送应用内更新指引、各系统安装链接和发布说明。

在 WorkStudio 仓库配置 Actions secrets `DINGTALK_RELEASE_APP_KEY`、`DINGTALK_RELEASE_APP_SECRET` 和 `DINGTALK_RELEASE_GROUP_ID`。机器人编码默认使用 AppKey。应用单独配置机器人编码时，使用 `DINGTALK_RELEASE_ROBOT_CODE`。预发布和手动补传 COS 只执行各自的发布流程。成功发送后本次发布保存回执，重跑同一次流水线会检查回执。

可用 `node scripts/notify-workstudio-dingtalk.mjs vX.Y.Z --preview` 检查已发布版本的消息内容和下载地址。

## 插件目录镜像

插件注册表（`Work-Agent/PluginRegistry`）的 `index.json` 与最新插件包同样镜像到该桶的 `data/plugins/`，客户端默认渠道读这里。插件发版与 App 发版无关：注册表 CI 在 `index.json` 更新后立即镜像。本仓库的 `.github/workflows/plugin-mirror.yml` 保留手动触发，用于补传遗漏对象或修复镜像（`force` 可重传已存在的包）。

```bash
export COS_SECRET_ID=...
export COS_SECRET_KEY=...
# 国内网络访问 GitHub 可先 export HTTPS_PROXY=http://127.0.0.1:7897
pnpm plugins:mirror                 # 上传缺失的包并刷新 data/plugins/index.json
pnpm plugins:mirror --dry-run       # 只下载校验并打印计划，不访问 COS
```

脚本按条目 `id` / `version` 生成不可变 key，先传包后写索引；已存在的包默认跳过。镜像版索引里的 `source` 指向镜像地址，图标等外链保持原样；条目带 `readme` 时内容同步到 `data/plugins/<id>/README.md` 并改写成镜像地址。注册表条目结构与校验规则见 [docs/plugin-registry.md](docs/plugin-registry.md)。

## SDK 发布判定

`scripts/release-sdk.mjs` 在 `verify` 里运行，规则：

- 预发布 tag → 跳过；
- npm 上还没有 `@work-studio/sdk` → 发布；
- SDK 版本等于 npm `latest`：
  - 自 npm 当前版本的 `gitHead` 以来 `packages/sdk` 没有变化 → 跳过；
  - 有变化 → 失败，要求 bump 版本；
  - 没有 `gitHead` 时回退到上一个稳定 tag；
- SDK 版本不等于 npm `latest`：
  - 大于 `latest` → 发布；
  - 否则失败。

脚本会把 `publish` / `version` 写入 `GITHUB_OUTPUT`，供 `sdk` job 使用。

## npm 认证

SDK 通过 npm Trusted Publisher（OIDC）发布，不使用长期 token：

1. 在 npm 包设置里为 `@work-studio/sdk` 配置 Trusted Publisher：`Work-Agent/WorkStudio`、workflow 文件名 `release.yml`，并允许 `npm publish`；
2. workflow 的 `sdk` job 声明 `id-token: write`（已配置）；
3. 不要配置 `NPM_TOKEN` 或 `NODE_AUTH_TOKEN`——同时存在会让 npm 走 token 而不是 OIDC。

要求 npm CLI ≥ 11.5.1（workflow 的 Node 24 自带版本满足）。provenance 只在公开源仓库生成：仓库私有时照常发布但不带 provenance，仓库转公开后自动附带 `--provenance`。

workflow 对已存在的 npm 版本会跳过 publish，便于重跑。

## 当前基线

`@work-studio/sdk@0.1.1` 已发布，npm 记录对应的 `gitHead` 是 `c481013`。下一次 release 从该提交开始比较 `packages/sdk` 的变化：没有变化就跳过，有变化则要求 bump SDK 版本。

## 手动检查

```bash
# 只判定，不发布（--tag 需指向已存在的 tag）
node scripts/release-sdk.mjs --tag v0.3.2

# 检查 npm 包内容
pnpm sdk:build
cd packages/sdk
npm pack --dry-run
```

## Release notes

`publish` job 会在 notes 末尾追加：

```text
SDK: `@work-studio/sdk@0.1.1` (published to npm)
```

或：

```text
SDK: `@work-studio/sdk@0.1.0` (unchanged)
```

重跑时已有 `SDK:` 行不会重复追加。
