# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 格式，并使用语义化版本。

## [Unreleased]

- 接入 DSH 0.2.2-rc.5 Host 工具注册、配置校验和卸载清理；工具暴露及调度默认关闭。
- 通过有界 stdin/stdout 子进程接入自备适配器，支持本地 Cookie/二维码和可选 OneBot 投递。
- 增加离线测试、覆盖率门槛及可复核的打包白名单；不随包分发第三方适配器。

## [0.1.0] - 2026-12-04

### Added

- 初始化 DSH 插件包、Cordis 配置补丁模板和中英文插件元数据。
- 建立 Node.js ESM、Python 3.11+、客户端和分层测试的目录结构。
- 添加项目说明、配置/API 约定、MIT 许可证及持续集成工作流。
- 添加原创 SVG 图标与本地忽略规则。

### Status

- 初版为基础骨架，入口尚不启动后台任务或网络请求。
