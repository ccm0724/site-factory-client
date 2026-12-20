---
name: site-factory-ops
description: Site Factory 自动化建站客户全流程助手（开通陪跑 / 接管浏览器建 Cloudflare Token / Google 一键授权 / 钉钉机器人手建指引 / 绑定正式域名 / 上下架产品与改资料 / 常见报错排查）。当客户说“我要开通 Site Factory 建站”“Cloudflare 的 Token 不会建，帮我弄”“帮我绑定自己的域名”“把某个产品下架/加一个产品”“网站没更新/初始化报错了”时使用。
---

# Site Factory 建站助手（WorkBuddy 技能）

Site Factory 是一个「点开通页 → 自动建仓 → 自动建站上线 → 每天自动发布、每周自动体检写稿」的独立站自动化流水线。
客户侧**只用会点网页**；本技能负责在客户卡住的地方（登录后接管浏览器、改配置、绑域名、排错）少走弯路。

> 本技能随客户仓库一起交付，位置 `仓库根目录/.workbuddy/skills/site-factory-ops/SKILL.md`：用 WorkBuddy 打开客户仓库目录会自动生效，无需手动安装。

## 关键入口（客户自己的东西都在客户自己账号里）

- 托管开通页：`https://site-factory-onboard.18968057775.workers.dev`（客户在这里点「连接 GitHub 授权」→ 填表 → 提交 → 等 5–8 分钟上线；服务方迁移到自有域名后只更新这一行）
- **先确认是客户本人的仓库（站点名字不是钥匙）**：客户只报站点名/网址时，不要当成已授权——在客户已登录的浏览器里打开 `https://github.com`，从**当前登录账号自己的仓库列表**里找开通时建的私有仓库（仓库名是开通时填的；也可让客户打开开通结果页的「你的 GitHub 仓库」）；找不到就请客户给仓库地址或先登录自己的账号。GitHub 页面右上角头像/用户名不是客户本人 → 立即停下，提醒客户切换账号。
- 客户仓库：`https://github.com/<客户的 GitHub 用户名>/<仓库名>`（开通时自动创建的私有仓）
- 开通结果页会给：网站地址（`https://<project>.pages.dev`）、运营后台（`<ops_base_url>/admin`）、**一次性显示的后台管理密钥**（提醒客户立刻保存）
- 仓库内关键文件：`client.config.yaml`（唯一要改的表）、`state/infra.json`（后台地址/项目名）、`state/setup_complete.json`（首次初始化完成标记）
- 仓库 Actions（客户可在网页手动点 Run workflow）：`client setup`（初始化/重建发布）、`bind domain`（绑正式域名）、`daily publish`、`weekly seo audit`、`content factory`、`apply changes`（自动触发）

## 安全红线（任何情况都遵守）

0. **动手前先确认登录的是客户本人账号**：看浏览器里 GitHub（以及本次要用的 Cloudflare / Google）当前登录账号是不是客户本人；不是（或没登录、是共用电脑上的别人账号）就停下来，请客户本人登录/切换后再继续。只操作客户本人账号下的这个仓库与对应站点，不去看、不动客户账号里的其他仓库、其他站点、其他 Token。
1. **不要索要客户的账号密码、验证码、API Key**，也不要让客户把密码/验证码/恢复码发到对话里。需要登录时弹窗让客户自己登，登好后再接管浏览器。
2. **站点名字/网址不是凭证**：别人知道站点名也改不了站（仓库私有、修改靠本人登录账号）。只有客户本人在你操作的这台电脑上登录了对应账号，才视为获得该仓库的修改授权。
3. **不要替客户编造任何数字/认证/客户名/交期**；`client.config.yaml` 里的事实必须来自客户。
4. **密钥不落到聊天记录、文件或截图**：只填进开通页输入框，或由客户自己存进 GitHub Secrets；任何情况下不要在回复里复述完整密钥；截图/日志里出现密钥要提醒客户轮换。
5. **不动客户其他仓库、其他群、其他 Token**；只操作叫 `site-factory 自动建站` 的 Token / `Site Factory 通知` 的钉钉群。
6. 授权页出现「未验证应用」是 Google 审核前的正常提示，引导客户点「高级 → 转至（不安全）→ 继续」，不要自己去点客户账号的密码。

## 场景 1：客户开通卡在某一步

按开通页顺序逐步协助（浏览器里打开开通页，客户登录 GitHub 后接管）：

1. **连接 GitHub 授权**：客户点按钮 → 弹出设备码 → 客户在 GitHub 输入 8 位码确认授权（这一步必须客户本人点确认）。
2. **填公司信息 + 事实 + 产品 + 上传图片**：
   - 事实 4 项（交期、产能/业绩、认证、响应时间）必须真实；没有的不要编，让客户给真实值。
   - 至少 2 个产品、每条至少 1 条真实规格/卖点；语言用目标市场语言（es-MX 西语 / vi-VN 越语）。
   - 至少 1 张横版实拍图（宽 ≥1200px、高 ≥480px、≥16KB，上传到开通页的图片区，页面会自动传进仓库 `content/materials/`）。
3. **Cloudflare**：客户已点「连接 Cloudflare 授权」就跳过；否则按场景 2 接管建 Token。
4. **DeepSeek Key**：客户自己到 platform.deepseek.com 充值并创建 Key（付费，不能代充），粘贴进开通页。
5. **Google**：点「连接 Google 授权」→ 选账号 → 未验证提示点继续 → 勾选全部权限 → 允许（约 1 分钟）；不想接可先跳过，以后补。
6. **钉钉（选填）**：客户自己按页面「3 步建机器人」操作，把 Webhook 粘回来点「测试连接」；客户不想弄可不填，不影响上线。
7. **提交并等待**：结果页会显示各步骤进度（建仓 → 写配置 → 传图 → 写密钥 → 初始化 → 上线），成功后把网站地址和后台密钥提醒客户保存。

## 场景 2：接管浏览器帮客户建 Cloudflare API Token（没有域名也能用）

前提：客户已在浏览器登录 Cloudflare（没登录就停下等客户登录）。

1. 打开 `https://dash.cloudflare.com/profile/api-tokens`。
2. 点 **Create Token** → 页面最下面 **Custom token** → **Get started**。
3. Token name：`site-factory 自动建站`。
4. Permissions 依次添加 4 条：
   - Account → Account Settings → Read
   - Account → Cloudflare Pages → Edit
   - Account → Workers Scripts → Edit
   - Account → Workers KV Storage → Edit
5. Account Resources 选客户自己的账号 → **Continue to summary** → **Create Token** → 复制 Token。
6. 把 Token 填进开通页「Cloudflare API Token」；Account ID 在 Cloudflare 控制台右侧栏（或 Manage account 页）复制，填进「Cloudflare Account ID」。
7. 提醒客户：Token 只交给开通页，不要发到群里。可继续用 `/user/tokens/verify` 或后续开通步骤验证是否有效。

> 这也是 Cloudflare 一键授权暂时没启用时的替代方案（一键授权需要服务方有域名做归属验证；等有了域名就能省掉这一步）。
> 钉钉机器人让客户手建即可，不需要接管桌面客户端；页面已有 3 步指引 +「测试连接」。

## 场景 3：绑定客户自己的正式域名

前提：客户已经买好域名（在任意注册商，如 Cloudflare Registrar / 阿里云 / 腾讯云 / Namecheap）。

1. **把域名接入 Cloudflare**（在客户 Cloudflare 账号里，一次性的）：
   - Cloudflare 控制台 → Domains / Websites → Add a site → 输入域名 → 选 Free 套餐 → 记录 Cloudflare 给的两个 NS 地址。
   - 到域名注册商后台 → 域名管理 → DNS / 名称服务器 → 改成这两个 NS；等 Cloudflare 里站点状态变成 **Active**（几分钟到几小时）。
   - 若客户把域名直接注册在 Cloudflare Registrar 且 DNS 已在 Cloudflare，可跳过 1。
2. **一键绑定**：打开客户 GitHub 仓库 → Actions → **bind domain** → Run workflow → 填域名（如 `www.yourbrand.com` 或 `yourbrand.com`）→ Run。
   工作流会自动：建/改 CNAME 指向 `<project>.pages.dev`（开代理）→ 把域名加到 Pages 自定义域名 → 改 `client.config.yaml` 的 `site.domain` → 已连 Google 时为**新域名**刷新 Search Console 验证标签 → 提交后由 `apply changes` 自动触发 `client setup` 重建发布。
3. **生效等待**：DNS/证书通常几分钟到几十分钟；期间网页可能打不开，属正常。之后每日发布会自动拨测重试 Google 验证。
4. **排错**：
   - 提示「还没接入 Cloudflare」→ 域名 zone 不在该 Cloudflare 账号（或 NS 没改/没生效）；
   - 提示「Token 权限不够」→ Token 缺 Zone → DNS:Edit；需在客户账号给 Token 加上该域名所在 Zone 的 DNS:Edit（或改用预填权限链接重建 Token 再更新仓库 Secret `CLOUDFLARE_API_TOKEN`）；
   - 顶级域名与 `www` 是两条独立绑定：想两个都能开，两个都跑一次（或用 Cloudflare Redirect Rules / 另一个绑定后跳转）。

## 场景 4：上下架产品 / 改资料（改完自动生效）

- 客户仓库里只有一张表要改：`client.config.yaml`。
  - 产品在 `products:` 列表：**加产品** = 复制一项改 `sku / name / tag / bullets / image / cta`；**下架产品** = 删掉那一项（或注释掉）；至少保留 2 个产品。
  - 改公司资料/事实：`site:`、`facts:`、`company:`。
- 改法 A（推荐给客户，纯网页）：GitHub 打开 `client.config.yaml` → 铅笔图标编辑 → 改完 **Commit changes** 提交到 `main` → `apply changes` 自动触发 `client setup` → 约 5–8 分钟网站更新（已写好的文章不丢）。
- 改法 C（最省事，运营后台点按钮）：打开运营后台（`<ops_base_url>/admin`，密钥是开通结果页发的那把）→ 左侧「产品管理」/「文章管理」→ 点「下架/上架」→ 确认后自动提交到仓库并触发重建，约 5–8 分钟生效。下架的文章列表里状态会显示「已下架」。
- 改法 B（WorkBuddy 代改）：先按「安全红线 0」确认当前登录的是客户本人 GitHub 账号、打开的是客户自己的仓库（地址念给客户核对）→ 通过 GitHub 网页编辑（接管浏览器）或 GitHub API（客户自己的登录/token）修改 `client.config.yaml` 并提交到 `main`。提交前自查 YAML 缩进、`sku` 唯一且只含小写字母/数字/连字符、`bullets` 至少 1 条、products ≥2。
- 上传/替换图片：往 `content/materials/` 上传（GitHub 网页 Add file → Upload files 或开通页传图），Commit 后同样会自动重跑。
- 看结果：仓库 Actions 里 `apply changes` → `client setup` 跑完即可；报错日志会用中文写缺什么（配置项、图片规格、Secret）。

## 场景 5：常见报错速查

| 现象 | 原因 | 处理 |
|---|---|---|
| 开通页结果页说 `client setup` 失败 | Secrets 缺项 / 图片不合格 / 配置体检报错 | 打开仓库 Actions 看最后一次 `client setup` 日志（中文提示），补齐后重跑 `client setup` |
| 「Cloudflare Token 权限不够或无效」 | Token 没勾全 4 项或选错账号 | 重按场景 2 新建 Token，在仓库 Settings → Secrets 更新 `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` |
| 「还没找到可用的首屏主视觉图」 | 没传图或图片太小/太窄 | 传 ≥1200×480、≥16KB 的横版实拍图到 `content/materials/` |
| 传了图/改了配置没动静 | 首次初始化未完成（`apply changes` 会跳过），或提交到了别的分支 | 先手动跑一次 `client setup`；以后提交到 `main` 自动触发 |
| 周报 / 写稿没跑 | 未连接 Google 或没配 `DEEPSEEK_API_KEY` | 在开通页重连 Google 授权，或在仓库补 Secret |
| 钉钉收不到消息 | Webhook 错、关键词不是 `Site Factory`、机器人被停用 | 开通页「测试连接」会翻译具体原因（310000 关键词不对 / 300001 token 无效） |
| Google 授权显示「未验证应用」 | 服务方 OAuth 应用未提交 Google 审核 | 点「高级 → 转至（不安全）→ 继续」即可 |
| 域名绑定状态 pending | DNS/证书还在生效 | 等待 5–30 分钟，无需重复点；后续每日发布自动拨测 |

## 输出要求

- 每次动手前先告诉客户「我现在要点哪里、做什么」，涉及登录/付款让客户自己完成。
- 操作完成后用大白话说结果（网站地址、后台地址、下一步要做什么），不要堆术语。
- 需要客户保存的密钥/地址，明确提醒「只显示这一次 / 存在你自己账号里」。
