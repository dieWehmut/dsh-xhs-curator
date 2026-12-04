# 贡献指南

请先阅读[行为准则](./CODE_OF_CONDUCT.md)和[项目说明](./README.md)。报告问题时可提供 Node、Python 与 DSH 版本，以及不包含凭证或私有笔记的最小合成用例。不要在议题、测试 fixture 或日志中粘贴 Cookie、二维码、真实用户资料或访问令牌。

## 开发与检查

- JavaScript 使用 ESM、`node:test` 和 ESLint。`npm ci` 从锁文件安装精确版本；新增运行依赖须说明原因。
- Python 使用 3.11+、`unittest` 和 Black。开发依赖见 [requirements-dev.txt](./requirements-dev.txt)，从新环境用 `python -m` 调用；不要复制已有虚拟环境。
- 修改 Host 入口时，保留工具默认隐藏、手动默认预览、独立的调度选择，以及卸载/超时/取消清理；不能把合成结果描述成真实服务已验证。必须继续拒绝明文凭证配置，不读取任何生产凭证作为测试数据。
- 调用适配器或发送端的测试只使用合成 fixture 与 mock HTTP，限定等待时间并回收子进程和临时文件。禁止引入用于绕开平台限制的功能。
- 测试与覆盖率指令见[项目说明](./README.md)。c8 门槛为行/语句/函数 ≥85%、分支 ≥75%，Python coverage 分支综合 ≥85%。
- 改动运行时文件时核对 `npm run pack:check`；生产包成员必须与精确白名单一致。仅允许维护者授权的本地验包，不因测试通过就自动发布。
