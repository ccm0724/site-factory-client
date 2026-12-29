# AGENTS.md — Site Factory 客户站仓库 · AI 助手工作指南

> 本仓库由 Site Factory 自动化建站流水线生成（私有仓库 = 客户官网 + 自动写稿 + 自动体检）。
> 任何 AI 助手（WorkBuddy / Claude Code / 其他 agent）在本仓库动手前，先读完本文件。
> **完整运维剧本与安全红线见 `.workbuddy/skills/site-factory-ops/SKILL.md`**（WorkBuddy 打开本仓库文件夹会自动加载）。

## 这个仓库是什么（30 秒版）

- 唯一要改的「表」：`client.config.yaml`（公司资料 / 事实 / 产品列表）。**提交到 `main` 即自动触发 `apply changes` → `client setup` 重建，约 5–8 分钟生效**，已写好的文章不丢
- 素材目录：`content/materials/`（换图 / 加图 = 上传后提交，同样自动重跑）
- 运行状态文件：`state/infra.json`（网站与运营后台地址）、`state/setup_complete.json`（初始化完成标记）、`state/onboard_missing.md`（开通缺项清单）、`state/trust_report.json`（信任台账结果）
- 运营后台：`state/infra.json` 里的 `ops_base_url` 加 `/admin`（产品 / 文章上下架点按钮即可）

## 常用操作速查（gh CLI / API 直连版）

前置：`gh` 已登录客户本人账号（或提供 repo scope 的 token），并确认仓库地址属于客户本人（见安全红线 0）。

```bash
# 看最近构建状态与失败原因（中文日志会写缺什么）
gh run list --workflow=client-setup.yml --limit 5
gh run view <run-id> --log-failed

# 改产品 / 资料：编辑 client.config.yaml 并提交 main，自动重建（无需手动触发）
#   手动补触发一次重建：
gh workflow run client-setup.yml

# 信任台账（noindex 解除用）：先体检，缺项补齐后再确认核验
gh workflow run trust-confirm.yml -f confirm=false   # 只体检，缺项写入 state/trust_report.json
gh workflow run trust-confirm.yml -f confirm=true    # 确认核验 + 自动重建解除 noindex

# 绑定正式域名（前提：域名 NS 已接入客户自己的 Cloudflare）
gh workflow run bind-domain.yml -f domain=www.example.com

# SEO 体检 / 自动写稿 / 手动补一次发布
gh workflow run weekly-seo-audit.yml
gh workflow run content-factory.yml
gh workflow run daily-publish.yml

# 官网 + 资料 自动拆解开通（website_url / lang 可留空，用已有配置）
gh workflow run auto-onboard.yml -f website_url=https://www.example.com -f lang=ru-RU
```

改 `client.config.yaml` 的自查项：YAML 缩进正确、`sku` 唯一（小写字母 / 数字 / 连字符）、每条 `bullets` ≥1、`products` ≥2、图片引用的文件确实在 `content/materials/`。

## 安全红线（摘要；完整版见技能文件）

0. **动手前先确认是客户本人账号**：浏览器 / gh 当前登录的 GitHub（以及 Cloudflare / Google）必须是客户本人；只操作这一个仓库和名为 `site-factory 自动建站` 的 Token，不动其他仓库 / 其他 Token。
1. **密钥不落对话**：不索要、不复述账号密码 / 验证码 / 完整 API Key；密钥只让客户自己存进 GitHub Secrets。
2. **事实不编造**：交期 / 产能 / 认证 / 客户名等必须来自客户原文，没有就问，不要猜。
3. **受管内容不要手改**：`.github/workflows/**`、仓库 Secrets、`.template-manifest.json` 清单里的脚本由服务方维护——除非服务方明确要求，改了会在下次同步时被覆盖。

## 哪些问题该找服务商（不要自行折腾）

- 模板 / 流水线级 bug：服务方修模板仓后，重跑开通页「保存并继续自动建站」会把最新修复自动同步进本仓库
- Cloudflare「一键授权」报错、权限组匹配问题、OAuth 回调报错
- 开通页（onboard 站点）本身不可用
- 其余优先按 `.workbuddy/skills/site-factory-ops/SKILL.md` 场景 6 的报错速查表自行处理
