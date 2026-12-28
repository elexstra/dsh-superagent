# dsh-superagent

`dsh-superagent-general` 是一个面向 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/DeepSeek-Harness) 的通用 SuperAgent 插件。它通过主会话接收与编排任务，在独立的 Worker Session 中执行，并把结果回传到主会话。

插件适用于调研、分析、写作、翻译、资料整理、文件操作与软件开发等通用任务；实际能力取决于 DSH 提供的工具、模型与当前授权。

## 核心能力

- **主会话编排**：接收请求、判断是否承接、拆分/路由工单、汇总结果。
- **Worker 执行**：每个工单在独立 Session 中执行，保留工具调用与交付过程。
- **来源接入**：支持会话来源与可选的飞书/GitHub 等来源适配（按配置启用）。
- **提示词与规则配置**：通过 DSH 管理面板查看与调整策略、提示词和技能。
- **原生面板**：查看消息、判断、任务、线程与订阅状态。

## 安装

1. 准备 Node.js（`^22.19.0` 或 `>=24`）与 pnpm。
2. 获取本仓库源码（或发布包），在 DSH 中安装/启用 `dsh-superagent-general`。
3. 打开侧边栏 **SuperAgent**，按需配置来源、策略与模型。

从源码构建：

```sh
git clone https://github.com/elexstra/dsh-superagent.git
cd dsh-superagent
pnpm install --frozen-lockfile
pnpm build
```

打包：

```sh
pnpm pack --pack-destination dist
```

## 配置与私有覆盖

公开仓库只包含通用代码与中性默认提示词样板。部署时的个人设定应放在本机私有层，不要提交到公开仓库：

- **提示词覆盖**：通过 SuperAgent 的 `PromptConfig.overrides`（管理面板/设置接口）覆盖内置 `prompts/*.md` 文本；团队分节（communication/scope/delivery）也通过配置保存。
- **本机私有配置**：主会话标题、通知前缀、preset 等可通过本机私有设置/环境变量覆盖（见代码中的 `superagent` 设置块与 `DSH_SUPERAGENT_*` 环境变量）。
- **私有 bundle/profile patch**：个人 preset/persona 放在本机私有 `cordis.patch.yml` / profile patch 中，不写入公开仓库的默认 patch。
- **运行态数据**：SQLite 数据库、会话归档、凭据、`.env`、本地日志与缓存等均应保持在本机私有目录并被 `.gitignore` 排除。

推送前建议运行脱敏守卫（工作树、git 历史，以及分支相对主干的改动）：

```sh
node scripts/check-public-safety.mjs --root .
node scripts/check-public-safety.mjs --root . --git
node scripts/check-public-safety.mjs --range origin/main..HEAD
```

## 文档

- [使用指南](docs/USER-GUIDE.md)
- [架构说明](docs/ARCHITECTURE.md)
- [提示词与规则](docs/PROMPTS.md)
- [上游与适配边界](docs/UPSTREAM.md)

## 许可

本项目以 **[MITNC-1.0 (MIT + NO CLAUDE License)](LICENSE)** 发布（`SPDX-License-Identifier: LicenseRef-MITNC-1.0`）。

本项目基于 DeepSeek Harness Team 的上游 SuperAgent 原型工作演化而来；上游原始 MIT 许可声明完整保留在 [LICENSE](LICENSE) 的 “Upstream Original Work Notice (MIT License)” 段落中。
