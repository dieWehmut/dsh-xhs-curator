# dsh-xhs-digest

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
| `onebot` | `baseUrl` 默认 `http://127.0.0.1:3000`；投递前必须选择 `groupId` / `userId` 之一。`tokenEnv` 可选，仅为凭证引用；`timeoutMs` 默认 `10000`，`maxNodes` 默认 `90`。 |
| `llm` | 可选：`url` 默认 `https://api.deepseek.com/chat/completions`，`model` 默认 `deepseek-v4-flash`，`timeoutMs` 默认 `60000`，可设 `prompt`。提供 `keyEnv` 引用后，候选公开笔记摘要才会发送给配置的 LLM 服务；不可用时按原顺序精选。 |

通过 Host Credentials 配置 `onebot.tokenEnv` / `llm.keyEnv` 对应的凭证；每次操作即时解析。不接受 `onebot.token` / `llm.key` 明文配置，也不允许在 HTTP URL 用户信息、查询串、片段中内嵌凭证；受信任的远程服务应使用 HTTPS。配置了 OneBot 凭证引用但解析不到时不投递。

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
