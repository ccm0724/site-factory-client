---
name: site-factory-ops
description: Site Factory 自动化建站客户全流程助手（开通陪跑 / 官网+PPTX 自动拆解开通 / 星核广场 Key / Cloudflare 一键授权（含 Token 手工兜底三步） / Google 一键授权 / 钉钉机器人手建指引 / 绑定正式域名 / 上下架产品与改资料 / 常见报错排查）。当客户说“我要开通 Site Factory 建站”“我只有官网和公司介绍 PPTX，帮我自动建站”“星核广场 Key 是什么、怎么填”“Cloudflare 的 Token 怎么建”“帮我绑定自己的域名”“把某个产品下架/加一个产品”“网站没更新/初始化报错了”时使用。
---

# Site Factory 建站助手（WorkBuddy 技能）

Site Factory 是一个「点开通页 → 自动建仓 → 自动建站上线 → 每天自动发布、每周自动体检写稿」的独立站自动化流水线。
客户侧**只用会点网页**；本技能负责在客户卡住的地方（登录后接管浏览器、改配置、绑域名、排错）少走弯路。

> 本技能随客户仓库一起交付，位置 `仓库根目录/.workbuddy/skills/site-factory-ops/SKILL.md`：用 WorkBuddy 打开客户仓库目录会自动生效，无需手动安装。
> 仓库根目录的 `AGENTS.md` 是给所有 AI 助手的入口速查（gh 命令直连版、安全红线摘要、升级路径）；浏览器操作以本技能为准，命令行直连以 `AGENTS.md` 为准。

## 关键入口（客户自己的东西都在客户自己账号里）

- 托管开通页：`https://onboard.guijukeji.com/start`（根域名 `https://onboard.guijukeji.com` 是公开介绍首页，点「开始开通」进入；旧地址 `https://site-factory-onboard.18968057775.workers.dev` 仍可用。客户在开通页点「连接 GitHub 授权」→ 填表 → 提交 → 等 5–8 分钟上线）
- **先确认是客户本人的仓库（站点名字不是钥匙）**：客户只报站点名/网址时，不要当成已授权——在客户已登录的浏览器里打开 `https://github.com`，从**当前登录账号自己的仓库列表**里找开通时建的私有仓库（仓库名是开通时填的；也可让客户打开开通结果页的「你的 GitHub 仓库」）；找不到就请客户给仓库地址或先登录自己的账号。GitHub 页面右上角头像/用户名不是客户本人 → 立即停下，提醒客户切换账号。
- 客户仓库：`https://github.com/<客户的 GitHub 用户名>/<仓库名>`（开通时自动创建的私有仓）
- 开通结果页会给：网站地址（`https://<project>.pages.dev`）、运营后台（`<ops_base_url>/admin`）、**一次性显示的后台管理密钥**（提醒客户立刻保存）
- 仓库内关键文件：`client.config.yaml`（唯一要改的表）、`state/infra.json`（后台地址/项目名）、`state/setup_complete.json`（首次初始化完成标记）
- 仓库 Actions（客户可在网页手动点 Run workflow）：`client setup`（初始化/重建发布）、`auto onboard`（官网+PPTX 自动拆解开通）、`bind domain`（绑正式域名）、`daily publish`、`weekly seo audit`、`content factory`、`apply changes`（自动触发）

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
   - 至少 2 个产品、每条至少 1 条真实规格/卖点；语言用目标市场语言（支持 13 种：es-MX 西语 / vi-VN 越语 / en-US 英语 / pt-BR 葡语 / fr-FR 法语 / de-DE 德语 / ru-RU 俄语 / ar-SA 阿语 / tr-TR 土耳其语 / id-ID 印尼语 / th-TH 泰语 / ja-JP 日语 / ko-KR 韩语）。
   - 至少 1 张横版实拍图（宽 ≥1200px、高 ≥480px、≥16KB，上传到开通页的图片区，页面会自动传进仓库 `content/materials/`）。
3. **星核广场 Key（重要·必须，客户自己注册）**：一个 Key 管两件事——① 建站完成后自动调 Gemini 4 复检（避免 AI 机翻味）；② 素材不够时 AI 生成高清图片兜底。自动拆解资料、写文章、SEO 诊断也共用这个 Key（调 DeepSeek-V4.1-Flash 模型），不用再单独填 DeepSeek Key。让客户打开开通页上的注册链接（https://nnn.lk888.ai/ ）用**自己的账号**注册 / 登录 → 在控制台创建 API Key → 粘贴进开通页「星核广场 API Key」。费用走客户自己的星核账号；Key 只保存到客户仓库 Secret `XINGHE_API_KEY`，开通页不留存。**不要让客户把 Key 发到对话里**。
4. **Cloudflare**：页面现在默认显示「**连接 Cloudflare 授权**」按钮（一键授权，已启用）——点它 → 在 Cloudflare 弹窗里登录/选账号 → 点 Allow 允许（约 1 分钟）→ 自动回到开通页并填好，授权后由 Worker 自动创建 4 项权限的 `site-factory 自动建站` Token 写入客户仓库 Secrets（客户不用手工建 Token；在授权页能看到应用名「site-factory 一键授权」及 6 项权限，其中 Memberships/Account Settings 为只读）。若页面显示的是手工 Token 输入区（`#cfManualBox` 出现，说明服务方临时切回手工模式），才按场景 2 的三步指引走。Cloudflare 账号若提示选不到账号，让客户管理员看 Manage Account → Members → Settings → Public OAuth App access 是否允许第三方应用。
5. **Google**：点「连接 Google 授权」→ 选账号 → 未验证提示点继续 → 勾选全部权限 → 允许（约 1 分钟）；不想接可先跳过，以后补。
6. **钉钉（选填）**：客户自己按页面「3 步建机器人」操作，把 Webhook 粘回来点「测试连接」；客户不想弄可不填，不影响上线。
7. **提交并等待**：结果页会显示各步骤进度（建仓 → 写配置 → 传图 → 写密钥 → 初始化 → 上线），成功后把网站地址和后台密钥提醒客户保存。

## 场景 2：Cloudflare 授权（优先一键授权；页面若是手工 Token 模式才走下面三步）

**首选：点一下「连接 Cloudflare 授权」**（开通页已挂到 `https://onboard.guijukeji.com/start` 并完成 Cloudflare OAuth 客户端域名验证、设为 public，已启用）：
1. 客户在开通页点「连接 Cloudflare 授权」→ 若没登录 Cloudflare 先登录（免费账号即可；Google/邮箱登录都行）。
2. 在 Cloudflare 同意页核对应用名「site-factory 一键授权」→ 点 **Allow / 允许**（客户会看到 6 项权限：Workers 编辑、Workers KV Storage 编辑、Pages 编辑、Account API Tokens 编辑、Account Settings 读取、Memberships 读取）。
3. 自动跳回开通页，显示已连接（Account ID 等自动填好）→ 直接去提交。
- 若客户账号管理员关了「Public OAuth App access」（同意页选不到账号）：让客户到 Manage Account → Members → Settings 打开 Public OAuth App access。
- 若同意页报 redirect_uri 不一致/应用不存在：联系服务方检查 `/api/auth/cf/callback` 与 OAuth 客户端配置（见 runbook 一次性配置）。

**兜底（仅当页面显示手工 Token 区，`#cfManualBox`）**：不需要接管浏览器（WorkBuddy 另开浏览器容易把客户前面填的内容弄丢）：
1. 客户已登录 / 注册好 Cloudflare 免费账号（没账号点开通页上的注册链接，免费）。
2. 在开通页点「打开已预填好 4 项权限的创建页」（链接已自动带上权限和名称，打开后在 Cloudflare 控制台核对 4 项权限齐全：Account Settings 读、Cloudflare Pages 编辑、Workers Scripts 编辑、Workers KV Storage 编辑）→ 滑到最下面点 **Continue to summary** → **Create Token** → 复制 Token（只显示一次）。
3. 把 Token 粘进开通页「Cloudflare API Token」输入框。页面会自动调 Worker `/api/cf/token/verify` 校验 Token，并**自动填好 Account ID**（显示「✓ Token 有效，已自动填好 Account ID」即可）。
- 若客户非要手工建：`https://dash.cloudflare.com/profile/api-tokens` → Create Token → 最下面 Custom token → Get started → 名称 `site-factory 自动建站` → 勾上述 4 项权限 → Account Resources 选客户自己的账号 → Continue to summary → Create Token。
- 提醒客户：Token 只交给开通页，不要发到群里。Account ID 若手动填，在 Cloudflare 控制台右侧栏 / Manage account 页复制，32 位十六进制字符。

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

## 场景 5：只有官网 + 业务介绍 PPTX/PDF → 自动拆解 → 缺什么补什么 → 自动建站

适合客户还不想/不会手工填完整 `client.config.yaml`：客户给「官网 URL + 业务介绍 PPTX/PDF（或 Word/Excel/文字/图片）」，系统自动拆解、填配置；齐了就自动建站，不齐就生成缺项清单，客户补传资料后自动继续。

**首选：引导客户走开通页极简模式（纯点网页，最省事）**——开通页登录后默认就是该模式：
1. 客户打开开通页 `https://onboard.guijukeji.com/start`（或在首页 `https://onboard.guijukeji.com` 点「开始开通」）→ 连接 GitHub → 连接 Cloudflare 授权（一键授权，点 Allow 即可）→ 填星核广场 Key；钉钉/Google 选填。星核广场 Key 由客户自己注册（重要），一个 Key 管两件事：建站完成后自动调 Gemini 4 复检（避免 AI 机翻味）、素材不够时 AI 生成高清图片兜底；拆解资料/写稿/SEO 也共用它（DeepSeek-V4.1-Flash），不用再填 DeepSeek Key。
2. 填官网地址 + 拖拽上传资料（PPTX / PDF 文字版 / DOCX / XLSX / 图片，最多 6 个、单个文档 ≤20MB、图片 ≤8MB、合计 ≤30MB；超过 20MB 的 PPT 建议另存为 PDF 再传）。
3. 点「开始自动拆解并建站」；页面自动显示进度：
   - 缺项：页面直接列出，能填的输入框填、图/资料可拖拽补传 → 点「保存并继续自动建站」；
   - 齐全：自动建站，约 5–8 分钟页面直接给出网站地址/后台地址/管理密钥。
   - 页面刷新或 OAuth 跳回不丢进度，自动续查。
   陪跑时：客户不会填的缺项，Agent 按 `state/onboard_missing.md` / `state/onboard_plan.json` 向客户要真实答案，**不要替客户猜**；然后让客户在开通页缺项卡片里填/补传（或按下面仓库方式操作）。

**仓库方式（备用 / WorkBuddy 代操作）**：

1. 按「安全红线 0」确认是客户本人账号与仓库。
2. 把客户的资料放进 `content/materials/`（GitHub 网页 Add file → Upload files；PPTX/公司介绍/产品册/PDF/图片都放这里）。PDF 支持文字版（Word/PPT 导出的）；扫描件/图片版 PDF 或旧版 `.doc/.xls/.ppt` 抽不了文字，提醒客户另存为 `.pptx/.docx/.xlsx/.txt` 或补一份文字版；PPTX/PDF 里的大图会自动被抽出来当主视觉/产品图候选。
3. 客户只填两项（改 `client.config.yaml` 后提交，或触发工作流时填在输入框里）：
   - `website_url`：客户官网（没有可不填）
   - `site.lang`：目标语言代码，13 选一：`es-MX`（墨西哥西语）、`vi-VN`（越南语）、`en-US`（英语-美国）、`pt-BR`（葡语-巴西）、`fr-FR`（法语）、`de-DE`（德语）、`ru-RU`（俄语）、`ar-SA`（阿语-沙特/海湾）、`tr-TR`（土耳其语）、`id-ID`（印尼语）、`th-TH`（泰语）、`ja-JP`（日语）、`ko-KR`（韩语）
4. 打开客户仓库 → Actions → **auto onboard** → Run workflow（`website_url` / `lang` 可留空，留空会用上一步里的配置；Agent 也可以用 `gh workflow run auto-onboard.yml -f website_url=... -f lang=es-MX`）。
5. 等约 1–3 分钟，看运行 Summary，或读仓库里的 `state/onboard_missing.md`（机器读 `state/onboard_plan.json`）：
   - **配置齐全**：工作流已自动触发 `client setup`，再等 5–8 分钟网站上线（日志会给网站地址/后台地址）。
   - **有缺项**：清单里列出的就是「原文里没找到、系统不编造」的信息。按清单逐条向客户要真实答案（交期/产能/认证/响应时间/市场/产品等）；客户补传资料到 `content/materials/` 或直接改 `client.config.yaml` 后提交到 `main`，会自动重新拆解；齐全即自动建站。
6. 原则：不要替客户猜或编造清单里缺的事实；AI 拆解只采用有原文逐字依据、数字能在原文找到的条目，被丢弃的条目会写在 `state/onboard_plan.json` 的 `warnings` 里。
7. 如果要在客户电脑本地直接跑：`node scripts/onboard_intake.mjs --apply --json`（缺 `DEEPSEEK_API_KEY` / `XINGHE_API_KEY` 时先加 `--no-llm` 只做规则识别；现在统一传 `XINGHE_API_KEY`，模型 `deepseek-v4.1-flash`）；配置齐全后 `--build` 可直接接建站。优先用 GitHub Actions / 开通页（云端已有 DeepSeek Key，客户不用配环境）。

## 场景 6：常见报错速查

| 现象 | 原因 | 处理 |
|---|---|---|
| 开通页结果页说 `client setup` 失败 | Secrets 缺项 / 图片不合格 / 配置体检报错 | 打开仓库 Actions 看最后一次 `client setup` 日志（中文提示），补齐后重跑 `client setup` |
| `auto onboard` 没有跑或提示跳过 | 还没启用自动拆解（首次需手动 Run workflow），或已完成初始化（后续由 `apply changes` 负责） | Actions → auto onboard → Run workflow；已上线的站改配置会自动重建 |
| 开通页上传的 PDF 提示「没有可抽取的文字」 | 扫描件/图片版 PDF 无文字层，或字体未带 ToUnicode 映射 | 换成文字版 PDF / PPTX / Word，或把关键参数写成 `.txt/.md` 一起上传（PDF 内嵌图片仍会被抽出当素材） |
| `auto onboard` 列了一堆缺项 | 官网/资料原文里没有这些信息（系统不编造） | 按 `state/onboard_missing.md` 向客户要真实答案：补传资料或改 `client.config.yaml` 后提交 |
| 「Cloudflare Token 权限不够或无效」 | Token 没勾全 4 项或选错账号 | 重按场景 2 用预填权限创建页新建 Token，在仓库 Settings → Secrets 更新 `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` |
| 「星核广场 API Key 还没填 / 无效」 | 没填或 Key 复制不完整，或星核账号余额不足 | 到星核广场控制台重新创建 / 复制 Key 粘进开通页；在仓库 Settings → Secrets 更新 `XINGHE_API_KEY`；余额不足先充值 |
| 「还没找到可用的首屏主视觉图」 | 没传图或图片太小/太窄 | 传 ≥1200×480、≥16KB 的横版实拍图到 `content/materials/` |
| 信任台账还缺资料 / 站点 noindex 不收录 | 证书扫描件 / 案例 / 工厂照片视频没传齐 | 开通完成页「信任台账」卡片会列缺项；把资料传到 `content/materials/` 后点「重新检查台账」，全齐后点「确认核验」（等价于人工跑 `trust_intake --confirm`，自动写 `last_verified` 并重建解除 noindex） |
| 绑定域名失败 / 提示还没接入 Cloudflare | 域名 NS 还没切到客户的 Cloudflare，或 zone 不在 Token 账号里 | 开通完成页「绑定正式域名」卡片填域名点绑定（自动 DNS CNAME + Pages 自定义域 + 配置回写 + 重建）；NS 未接入时按卡片引导：Cloudflare 添加站点 → 注册商改 NS → Active 后重试 |
| 传了图/改了配置没动静 | 首次初始化未完成（`apply changes` 会跳过），或提交到了别的分支 | 先手动跑一次 `client setup`；以后提交到 `main` 自动触发 |
| 周报 / 写稿没跑 | 未连接 Google 或没配 `XINGHE_API_KEY`（星核广场 Key，写稿/SEO 也走它） | 在开通页重连 Google 授权，或在仓库补 Secret `XINGHE_API_KEY` |
| 钉钉收不到消息 | Webhook 错、关键词不是 `Site Factory`、机器人被停用 | 开通页「测试连接」会翻译具体原因（310000 关键词不对 / 300001 token 无效） |
| Google 授权显示「未验证应用」 | 服务方 OAuth 应用未提交 Google 审核 | 点「高级 → 转至（不安全）→ 继续」即可 |
| 域名绑定状态 pending | DNS/证书还在生效 | 等待 5–30 分钟，无需重复点；后续每日发布自动拨测 |

## 输出要求

- 每次动手前先告诉客户「我现在要点哪里、做什么」，涉及登录/付款让客户自己完成。
- 操作完成后用大白话说结果（网站地址、后台地址、下一步要做什么），不要堆术语。
- 需要客户保存的密钥/地址，明确提醒「只显示这一次 / 存在你自己账号里」。
