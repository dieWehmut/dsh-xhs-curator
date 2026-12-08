# dsh-xhs-curator

DeepSeek Harness（DSH）Host 插件：查找小红书公开笔记、按日去重、按需精选，并可将结果投递到一个 OneBot 群聊或私聊目标。

**默认不抓取、不登录、不发送。** Host 工具和定时器均需显式启用。包内只有适配器调用桥，不包含或自动下载第三方适配器。没有已验证并获准使用的兼容适配器时，本包不能进行真实抓取或扫码登录；调用会返回 `ADAPTER_UNAVAILABLE`。本项目用合成数据和本机 mock 验证，不代表现场登录或平台兼容性。

## Host 配置

- Node.js 22+；开发工具链使用最新版 Node 22.x（≥22.13）或 Node 24.x。Python 3.11+。Host 对接版本为 DSH `0.2.2-rc.5`。
- [bundle 补丁](./cordis.patch.yml)挂载 [Host 入口](./index.js)。安装/配置由维护者使用测试 profile 的 DSH 插件管理能力完成；不要手工覆盖生产 profile。入口需要 Host 的 `tools` 和 `credentials` 服务。空配置通过校验但工具与调度均不启用。
- 把下例作为插件条目的 `config` 对象，而非全局 profile 补丁。仅使用自己审计并有权使用的适配器及其依赖；请遵守服务条款、访问权限和频率限制。这个包不实现签名、挑战应对、代理或规避平台限制。

```yaml
expose: false
dryRun: true
scheduler:
  enabled: false
keywords: [AI, 大模型]
noteTime: 2
keywordDelayMs: 2000
# Host 凭证引用名；不要填写实际密钥。未配置 LLM 时按候选顺序精选。
llm:
  keyEnv: XHS_DIGEST_LLM_KEY
# 只有明确需要发送时，再配置可信网关、凭证引用和单一目标。
# onebot:
#   mode: text # 默认合并转发文本；pdf 与 image 需要 dsh-digest-delivery
#   imageWithText: false # image 模式下附带摘要文本
#   imageTextAttached: false # true 时文本与图片同一条消息（默认先文本后图片）
#   baseUrl: https://trusted-gateway.example
#   tokenEnv: XHS_DIGEST_ONEBOT_TOKEN
#   groupId: '示意群号，替换为已获授权的目标'
```

| 配置 | 默认值与行为 |
| --- | --- |
| `expose` | `false`，不注册模型工具。设为 `true` 时注册到 Host 的工具表；请用 Host 工具权限把操作限制在可信代理。 |
| `dryRun` | `false`；设为 `true` 时强制所有日报运行跳过 OneBot 和状态写入。手动工具另有默认预览保护。 |
| `scheduler.enabled`, `scheduler.intervalMs` | `false`、`86400000`；开启后等待首个间隔才运行，与手动及登录任务互斥。 |
| `pythonBin`, `vendorDir` | `python3`，`~/.local/share/dsh-xhs-digest/adapter`。可指定独立虚拟环境的 Python 解释器。适配器代码与主机进程同权限，不能视为沙箱。 |
| `cookiePath`, `qrPath`, `statePath` | 默认在 `~/.local/share/dsh-xhs-digest/` 中，分别为 `cookie.json`、`qrcode.png`、`digest-state.json`。三个路径必须不同；请使用仅操作员可访问的本地目录。 |
| `keywords`, `fetchPerKeyword`, `selectCount` | `['AI', '人工智能', '大模型']`，每词 `12` 条候选，最多精选 `5` 条。 |
| `noteTime`, `sortType` | 适配器枚举 `0..3`（默认 `2`，`0` 不筛时间）、`0..4`（默认 `1`）；只接受整数。 |
| `keywordDelayMs`, `timeoutMs`, `loginTimeoutSeconds` | 词间等待 `2000` ms（`0` 不等待），查询子进程超时 `120000` ms，扫码窗口 `180` s。省略取默认，显式 `null` 不合法。 |
| `onebot.mode` | `text`（默认），复用现有 OneBot 合并转发节点；`pdf` 通过共享包 `dsh-digest-delivery` 生成并投递 PDF；`image` 通过共享包投递 1 张封面图（封面优先）。仅支持这三个值。 |
| `onebot` | `baseUrl` 默认 `http://127.0.0.1:3000`；投递前必须选择 `groupId` / `userId` 之一。`tokenEnv` 可选，仅为凭证引用；`timeoutMs` 默认 `10000`，`maxNodes` 默认 `90`。`imageWithText` 默认 `false`，`imageTextAttached` 默认 `false`，两者只影响 `image` 模式，且必须是布尔值。 |
| `llm` | 可选：`url` 默认 `https://api.deepseek.com/chat/completions`，`model` 默认 `deepseek-v4-flash`，`timeoutMs` 默认 `60000`，可设 `prompt`。提供 `keyEnv` 引用后，候选公开笔记摘要才会发送给配置的 LLM 服务；不可用时按原顺序精选。 |

通过 Host Credentials 配置 `onebot.tokenEnv` / `llm.keyEnv` 对应的凭证；每次操作即时解析。不接受 `onebot.token` / `llm.key` 明文配置，也不允许在 HTTP URL 用户信息、查询串、片段中内嵌凭证；受信任的远程服务应使用 HTTPS。配置了 OneBot 凭证引用但解析不到时不投递。

### text / pdf / image 投递

- `text` 是默认模式，完全沿用 `lib/publisher.mjs` 的合并转发文本、分批评分和请求格式；该分支不加载共享包。
- `text` 与共享包使用同一套 OneBot 响应校验：响应必须是带整数 `retcode` 的 JSON 对象且 `retcode` 为 `0`；`status` 为 `async`（异步受理，投递未确认，`ONEBOT_ASYNC_PENDING`）、缺少 `data` 或 `data` 为 `null`（`INVALID_ONEBOT_DATA`）、`retcode` 不是整数（`INVALID_RETCODE`）都会以 `PUBLISH_FAILED` 拒绝本次操作，不写入去重成功状态。
- `pdf` 先把日报映射为 `{ title, source, generatedAt, items: [{ title, source, publishedAt, summary, url }] }`，再通过动态 `import('dsh-digest-delivery')` 调用 `renderPdfBuffer(digest)` 生成 Buffer，并把 `options.pdf` 连同网关、目标和超时交给 `deliverDigest(digest, options)`；不传递 `outputPath`。共享包负责实际 PDF 渲染和群/私聊上传；请显式安装受信任的 `dsh-digest-delivery@^0.2.0`，不能只看 npm 的退出码，必须检查共享包真实落盘且可导入。该可选 peer 未发布到 npm 公共 registry；本次使用经审计的 GitHub Release tarball。
- 未发布共享包的本地开发可将 `DSH_DIGEST_DELIVERY_MODULE` 设为实现入口的 **本地 `file:` URL**（绝对路径请用 `pathToFileURL` 转换），仅 PDF 与 image 模式读取该变量。缺失或导出不符合约定时返回明确的 `PUBLISH_FAILED`；`text` 不受影响。文件 URL 指向的模块与 Host 同权限，不能使用不可信代码。
- PDF 生成或上传失败同样拒绝本次日报操作，不写入去重成功状态；重试可能重复已实际送达的内容。共享包的 `formatDigestText` 也作为接口契约检查项，但默认文本仍由本仓库原有 publisher 生成。
- `image` 只发 1 张图：先按 `cover`（字符串，或对象内的 `url_default` / `urlDefault` / `url` / `url_pre`；也接受 `coverUrl` / `cover_url`）取封面 URL，封面优先，没有封面时返回 `null`。
- 封面下载复用本插件既有 fetcher（`onebot.fetch`，可注入）与 `onebot.timeoutMs` 超时：只接受 `http` / `https`，拒绝环回、私网、链路本地、云元数据与其它非公开地址，检查 DNS 返回的全部记录，并以 `manual` 模式逐跳校验重定向（最多 3 跳）；还校验 `content-type` 为 `image/*` 且魔数是 PNG / JPEG / GIF / WebP 之一，上限 5 MiB。任何失败（无封面、下载失败、非图片、超限）都写日志并退回 `text` 模式投递，不会让整轮日报失败。
- 已知限制：Node 内置 fetch 不能把连接固定到此前审核的 IP，DNS 校验与实际连接之间仍有 TOCTOU / DNS rebinding 窗口。不要把它当作下载不可信 URL 的完整安全边界；只允许可信封面来源，并在外层网络策略限制出口。
- 下载成功后调用 `deliverDigest(digest, { mode: 'image', image, imageFilename, imageText, imageTextMode, maxImageBytes })`：`imageWithText` 为 `true` 时把 `formatDigestText(digest)` 作为 `imageText` 传入，否则不传；`imageTextAttached` 为 `true` 时 `imageTextMode` 为 `attached`（文字作为图片前的 text segment，一次请求），否则为 `separate`（先发一条独立文本再发图，两次请求）。
- `image` 的已读/去重语义与 `text` / `pdf` 完全一致：只有共享包返回 `ok === true` 且 `confirmation === 'confirmed'` 才算成功并写入去重状态；未确认的响应会以 `PUBLISH_FAILED` 拒绝本次操作，不标记已发送。

以下仅演示本地开发入口，不要填入生产 profile：

```sh
export DSH_DIGEST_DELIVERY_MODULE="$(node -e "process.stdout.write(require('node:url').pathToFileURL('/absolute/path/to/dsh-digest-delivery/src/index.js').href)")"
```

## 工具与安全边界

首次由操作员在隔离环境配置 `vendorDir`、`pythonBin` 及适配器依赖；保持调度关闭，只把工具开放给可信代理。已有合法会话时可提供私有 Cookie 文件，否则由用户明确同意后启动本地扫码。先做预览，确认数据源和目标配置，再决定是否允许投递。

- `xhs_digest_run({})` 默认预览，返回计数和笔记 ID，不向 QQ 投递、更改去重状态；预览仍调用已配置的查询适配器及可选 LLM。只有用户明确授权且配置了目标时才使用 `{ "dryRun": false }` 发送。
- `xhs_digest_login({ "confirm": true })` 需用户明确同意；`confirm` 不是访问控制。仅使用显式配置、兼容的适配器及其 `qrcode` 依赖。二维码由操作员从 Host 本地 `qrPath` 查看，扫码会话 Cookie 原子写入 `cookiePath`，二者均不经模型对话传输。POSIX 上文件仅拥有者可读写；读取 Cookie 时拒绝非普通、非拥有者或权限过宽的文件。不要在共享目录中保留二维码或 Cookie。
- 日报只提交成功投递后的去重状态（按 UTC 日期）；多批发送若部分成功后失败，重试可能重复前面的已投递批次。预览不提交状态。插件卸载清除注册和定时器并取消当前任务。
- 子进程通过有界、可取消的 JSON 请求/响应通信，凭证不会放入命令行、子进程环境或诊断。可见错误只保留固定消息，不回显适配器原文、Cookie、令牌、二维码或凭证文件路径。预览结果不包含笔记全文。

## 本地开发与验证

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm run lint
npm run check
npm run test:coverage
npm run build
npm run pack:check

# 用新建 venv；旧目录迁移后的 console-script 可能还指向旧绝对路径。
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements-dev.txt
.venv/bin/python -m black --check lib tests/unit/test_python.py
mkdir -p coverage
.venv/bin/python -B -m coverage run -m unittest discover -s tests/unit -p 'test_*.py'
.venv/bin/python -m coverage report
```

JavaScript 测试只用合成笔记、受限假子进程和本机 loopback HTTP。Python 测试使用 mock 适配器和临时文件。可运行 `node scripts/smoke-host.mjs /path/to/installed/@deepseek-ai/dsh` 验证交付包与真实 Host 库的 `apply`、配置更新、注册和卸载（隔离内存 Context，不启动任何 profile）。GitHub CI 在 Node 22/24 与 Python 3.11 运行离线用例；手动验包工作流只产出 Actions tarball，不创建 tag、Release 或发布至注册表。`npm run pack:check` 要求打包文件与独立白名单完全相同；不打包适配器、依赖、测试、覆盖率、环境或凭证文件。

见[贡献指南](./CONTRIBUTING.md)及 [MIT 许可证](./LICENSE)。独立适配器和第三方组件遵循各自许可证。
