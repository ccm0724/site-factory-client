# 客户站 · 使用说明（5 步上线，之后自动运行）

> 这个仓库是一个「自动建站 + 自动写稿 + 自动体检」的客户站模板。
> 你只需要做 4 件事：**改一张表、上传图片、配几个密钥、点一下初始化**。之后每天自动发布、每周自动体检、每周自动写文章。

> **如果这个仓库是通过「Site Factory 一键开通」网页自动创建的**：下面的第 1–4 步（建仓、上传图片、填写配置、保存密钥）开通页已经替你做完，直接看第 5 步确认上线结果即可；以后改资料再回来改 `client.config.yaml` 重跑初始化。

---

## 你只需要准备

| 项目 | 说明 | 是否必须 |
|---|---|---|
| GitHub 账号 | 用本模板新建一个你自己的网站仓库 | 必须 |
| Cloudflare 账号 | 用来托管网站和运营后台（免费额度足够） | 必须 |
| 星核广场 API Key | 建站后 Gemini 4 复检（避免 AI 机翻味）、素材不够时 AI 生成高清图片兜底；拆解资料/写文章/SEO 也共用（调 DeepSeek-V4.1-Flash） | 必须 |
| 钉钉群机器人 | 接收周报、待确认提醒、故障告警 | 选填（建议） |
| Google 账号 | 接入搜索数据（GSC/GA4）后，周报才有搜索数据 | 选填（建议） |

---

## 第 1 步：创建你的网站仓库

1. 打开模板仓库页面，点右上角 **Use this template**（或复制本仓库文件夹）→ **Create a new repository**。
2. 名字随意（例如 `my-site`），建议选 **Private（私有）**，点 Create。
3. 进入你自己的仓库页面。

---

## 第 2 步：上传图片（放在 `content/materials/`）

1. 打开仓库里的 `content/materials` 文件夹 → 右上角 **Add file → Upload files**。
2. 上传这几类真实素材（有多少传多少，**至少 1 张横版主视觉图**）：
   - **主视觉图**：工厂/产线/产品/应用场景横图，宽度 ≥1200px（建议 ≥1600px）、高度 ≥480px、JPG/PNG/WebP、文件 ≥16KB（不能太小）
   - **公司 Logo**（JPG/PNG）
   - **产品图 / 工厂图 / 案例图**（3–10 张随意）
   - 也可以上传公司介绍文字资料（txt / md / docx / xlsx / pdf 文本版）
3. 点 **Commit changes** 保存。
   > 文件名随意；不要用网图或带别人水印的图，系统只认你真实上传的素材。

---

## 第 3 步：填写 `client.config.yaml`（唯一要改的文件）

在仓库里点开 `client.config.yaml` → 右上角铅笔图标（Edit）→ 照着下面示例把内容换成你自己的真实信息 → **Commit changes**。

**填写要点：**
- `site.id`：小写字母/数字/连字符（如 `acme-mx`）
- `site.project`：Cloudflare Pages 项目名，3–53 位小写字母/数字/连字符（如 `acme-site`），全球唯一
- `site.lang`：目标语言代码，支持 13 种：`es-MX`（西语-墨西哥/拉美）、`vi-VN`（越语-越南）、`en-US`（英语-美国）、`pt-BR`（葡语-巴西）、`fr-FR`（法语-法国）、`de-DE`（德语-德国）、`ru-RU`（俄语-俄罗斯）、`ar-SA`（阿语-沙特/海湾，从右到左排版）、`tr-TR`（土耳其语）、`id-ID`（印尼语）、`th-TH`（泰语）、`ja-JP`（日语）、`ko-KR`（韩语）
- `site.domain`：暂时没有域名就留空 `""`（会先用 `xxx.pages.dev` 测试地址跑起来；以后绑好域名再改这里、重新初始化一次）
- `facts` 四项（交期/业绩/认证/响应）**必须真实**，会直接显示在首页；没有的不要编，按实际情况写
- `products` 至少填 2 个真实产品（示例在 `client.config.yaml` 里注释着，复制后改内容；建议填目标语言）

**完整示例（可直接参考）：**

```yaml
version: 1
site:
  id: "acme-mx"
  name: "ACME Soluciones Industriales"
  brand: "ACME"
  lang: "es-MX"
  domain: ""
  project: "acme-site"
  industry: "auto"
  sector: "bombas y filtración industrial"
  product: "bombas industriales"
  market: "plantas de agua en México"
  origin: "Monterrey, México"
  years: 12
  email: "ventas@acme.com"
  phone: "+52 81 1234 5678"
  primary_color: "#127bbf"
  accent_color: "#12b287"

facts:
  lead_time: "15–30 días"
  capacity: "200+ proyectos"
  certification: "ISO 9001"
  response: "24 h"

website_url: "https://www.acme.com"

company:
  name_zh: ""
  name_en: "ACME Soluciones Industriales S.A. de C.V."
  location: "Monterrey, Nuevo León"
  founded: "2012"
  employees: "50-100"
  certifications: ["ISO 9001"]
  strengths:
    - "Fábrica propia con control de calidad por lote"
    - "12 años de experiencia en proyectos industriales"

ga4:
  measurement_id: ""
  property_id: ""

products:
  - sku: "bomba-centrifuga"
    name: "Bomba centrífuga industrial"
    name_en: "Industrial centrifugal pump"
    tag: "Alta eficiencia"
    bullets:
      - "Caudal: hasta 200 m³/h"
      - "Presión: hasta 16 bar"
      - "Motor IE3 disponible"
    image: ""
    cta: "Solicitar cotización →"
  - sku: "sistema-filtracion"
    name: "Sistema de filtración industrial"
    name_en: "Industrial filtration system"
    tag: "A medida"
    bullets:
      - "Filtración 5–100 μm"
      - "Cabezal en acero inoxidable 304"
    image: ""
    cta: "Solicitar cotización →"

glossary: []
```

> 如果某个产品有自己的图，把文件名（如 `producto-1.jpg`）填到该产品 `image:`，前提是这个文件也已经上传到 `content/materials/`。

---

## 第 4 步：配置 GitHub Secrets（仓库 Settings → Secrets and variables → Actions）

打开你仓库的 **Settings → Secrets and variables → Actions → New repository secret**，逐个添加：

| Secret 名称 | 填什么 | 必须 |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | Cloudflare API 令牌（见下方 A） | 必须 |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 账号 ID（见下方 A） | 必须 |
| `OPS_ADMIN_KEY` | 你自己设的一串随机字符（**≥16 位**，建议 24 位字母数字混排；后台登录和管理密钥都用它，请存好） | 必须 |
| `XINGHE_API_KEY` | 星核广场 API Key（见下方 B；**重要**：建站后自动调 Gemini 4 复检避免 AI 机翻味、素材不够时 AI 生成高清图兜底；拆解资料/写稿/SEO 也共用它） | 必须（开通页会自动写入） |
| `DINGTALK_WEBHOOK_URL` | 钉钉群机器人 Webhook 地址（见下方 C） | 选填 |
| `GOOGLE_CREDENTIALS_JSON` | 用开通页「连接 Google 授权」时自动写入（无需手工填）；也可手工填 Google 授权 JSON（`authorized_user`） | 自动写入 |
| `GSC_SERVICE_ACCOUNT_JSON` | Google 服务账号 JSON 全文（手工方式，见下方 D；与 `GOOGLE_CREDENTIALS_JSON` 二选一） | 选填 |
| `INDEXNOW_KEY` | 16–128 位字母数字随机串（Bing 收录提交用，选填） | 选填 |

### A. Cloudflare（网站部署 + 运营后台）
1. 登录 https://dash.cloudflare.com ，右上角头像 / 左侧 **Manage Account** → 复制 **Account ID**（32 位字符）→ 填到 `CLOUDFLARE_ACCOUNT_ID`。
2. 打开 https://dash.cloudflare.com/profile/api-tokens → **Create Token** → 拉到最下面 **Create Custom Token**：
   - Token name：随便写（如 `site-factory`）
   - **Permissions** 依次添加这 4 条：
     - Account → **Cloudflare Pages** → Edit
     - Account → **Workers Scripts** → Edit
     - Account → **Workers KV Storage** → Edit
     - Account → **Account Settings** → Read
   - **Account Resources**：Include → 你的账号（All accounts 也行）
   - Continue → Create Token → 复制令牌（只显示一次）→ 填到 `CLOUDFLARE_API_TOKEN`。
3. 刚注册的 Cloudflare 账号如果用 API 首次创建 Workers 子域失败：打开 Cloudflare 控制台 → **Workers & Pages** → 按提示点一次开通 Workers（免费），再重跑初始化即可。

### B. 星核广场 API Key（一个 Key 管两件事 + 写稿/SEO 共用）
1. 打开 https://nnn.lk888.ai/ → 用你自己的账号注册 / 登录 → 在控制台创建一个 API Key（通常 `sk-` 开头）。
2. 复制后填到 `XINGHE_API_KEY`（走开通页的，开通页里填过就会自动写进这里，不用再手工加）。
3. 费用直接在你自己的星核账号里结算。这个 Key 主要管两件重要的事：① 建站/重建完成后自动调 Gemini 4 复检成品页面（检查并改掉生硬表达，避免 AI 机翻味）；② 素材不够时 AI 生成高清图片兜底（缺产品图 / 配图时自动补上）。
4. **不用再单独申请 DeepSeek 账号或填 DeepSeek Key**：自动拆解资料、写文章、SEO 诊断统一走这个星核 Key，调 DeepSeek-V4.1-Flash 模型（客户仓库工作流已配好）。没配 `XINGHE_API_KEY` 时写稿、复检与生图会自动跳过，不阻塞上线。

### C. 钉钉群机器人（接收提醒 / 点确认）
1. 钉钉建一个群（只有自己也可以）→ 群设置 → 机器人 → 添加机器人 → **自定义（Webhook）**。
2. 安全设置选 **自定义关键词**，关键词填：`Site Factory`（必须完全一致；不要选加签）。
3. 复制 Webhook 地址 → 填到 `DINGTALK_WEBHOOK_URL`。

### D. Google 搜索数据（选填，按需再接）
> 不配也能正常建站、发布、写稿；只是周度搜索体检不会跑。
> **推荐**：直接用开通页的「连接 Google 授权」——它会自动建 GA4 媒体资源+数据流、把站点加入 Search Console、生成验证标签，并把凭据写成 `GOOGLE_CREDENTIALS_JSON`，不需要下面 1–5 步。
> 下面是**手工方式**（不想用一键授权时）：
1. 打开 https://console.cloud.google.com → 新建项目 → **APIs & Services → Library** 启用两个 API：`Google Search Console API`、`Google Analytics Data API`。
2. **IAM & Admin → Service Accounts → Create Service Account** → 名字随意 → 创建 → 进入该服务账号 → **Keys → Add key → Create new key → JSON** → 下载 JSON 文件。
3. 复制 JSON 文件的**全部内容** → 填到 `GSC_SERVICE_ACCOUNT_JSON`。
4. 打开服务账号详情页，复制它的邮箱（形如 `xxx@xxx.iam.gserviceaccount.com`）：
   - **Google Search Console**（https://search.google.com/search-console）：添加资源（网址前缀填 `https://你的域名/`）→ 设置 → 用户和权限 → 添加用户 → 粘贴服务账号邮箱 → 权限选 **Owner（所有者）**。
   - **GA4**（https://analytics.google.com）：管理 → 媒体资源访问管理 → 添加用户 → 粘贴服务账号邮箱 → 角色选 **查看者**。
5. 如果要用 GA4 数据：在 GA4 管理 → 数据流 → 添加/打开网站数据流，复制 **衡量 ID**（`G-XXXXXXXXXX`）填到 `client.config.yaml` 的 `ga4.measurement_id`；GA4 管理 → 媒体资源设置里复制 **媒体资源 ID**（纯数字）填到 `ga4.property_id`。

---

## 第 5 步：点一下「客户站一键初始化」

1. 打开仓库顶部 **Actions** 标签页。
2. 左侧点 **client setup** → 右侧 **Run workflow** → 绿色按钮 **Run workflow**。
3. 等待约 5–8 分钟（第一次要装依赖 + 建站 + 部署 + 开通运营后台）。
4. 成功后：
   - 这次运行的日志最后会显示**你的网站地址**（`https://<project>.pages.dev`）和**运营后台地址**（`https://<project>-ops.<子域>.workers.dev/admin`，登录密钥就是 `OPS_ADMIN_KEY`）。
   - 打开网站地址检查页面；打开后台地址可以看询盘、指标。
   - 如果哪一步红了：日志里会**用中文直接写缺什么**（例如「GitHub Secret 缺少 CLOUDFLARE_API_TOKEN」或「还没找到可用的首屏主视觉图」），按提示补齐后重新点一次「client setup」即可。

---

## 方式 B：只有官网 + 业务介绍 PPTX/PDF？（自动拆解 → 缺什么补什么 → 自动建站）

不想手工填完整配置时用这个方式。**最省事的是直接用开通网页的极简模式**（开通页登录后默认就是它）：

1. 打开开通页 → **连接 GitHub**、填运行密钥（星核广场 Key（重要，一个 Key 管复检/生图，写稿 SEO 也共用）、Cloudflare Token（粘贴后自动校验并填 Account ID）；钉钉、Google 选填）。
2. 填客户**官网地址**，把业务资料直接**拖进去**：业务介绍 PPTX、PDF（文字版）、DOCX、XLSX 和实拍图（最多 6 个，单个文档 ≤20MB、图片 16KB–8MB，合计 ≤30MB；超过 20MB 的 PPT 建议另存为 PDF 再传）。
3. 点「**开始自动拆解并建站**」后就不用管了，页面自动跟踪：
   - **还差信息** → 页面直接列出缺项：能填的直接在输入框填（如年限、市场、认证），主视觉图/产品资料可拖拽补传 → 点「保存并继续自动建站」，会自动重新拆解；
   - **齐全** → 自动初始化并上线（约 5–8 分钟），完成后页面直接显示网站地址、后台地址和管理密钥。
   - 刷新页面或授权跳转回来不会丢进度，会自动回到拆解结果/缺项清单。

也可以全程在仓库里完成（不用开通页）：把资料放进 `content/materials/` → 填 `website_url` 和 `site.lang` → Actions → **auto onboard** → Run workflow → 运行 Summary 和 `state/onboard_missing.md` 列出缺什么，按清单补传资料或改配置后提交到 `main` 会自动重跑；齐全自动建站。
- 注意：自己 clone 模板建仓的，`auto onboard` 首次需手动 Run workflow 启用；通过开通页建仓的会自动启用。
- PDF 需要是文字版（Word/PPT 导出的 PDF 一般可以）；扫描件/图片版 PDF 抽不出文字，请改传 PPTX/Word，或把关键参数写成 `.txt/.md` 一起传。PPTX/PDF 里的大图会自动抽出来当主视觉/产品图候选。

**说明**：官网/文档里的数字、认证、交期、产能、响应时间必须有原文出处才会被采用（AI 拆解每条都要原文逐字证据，数字必须在原文出现）；完整拆解记录在 `state/onboard_plan.json`（每条带来源）。

---

## 之后会自动发生什么

| 时间（北京时间） | 自动任务 | 你要做什么 |
|---|---|---|
| 每天 21:00 | 重新构建网站 → 部署上线 → 拨测 → 更新后台指标 → 异常推钉钉 | 无 |
| 每周一 09:00 | 搜索周报（点击/曝光/涨跌页/Google 更新）→ AI 生成标题/描述优化 → 低风险自动上线，其余发钉钉确认页 | 看钉钉；点链接选同意/不用改 |
| 每天 09:00–23:00 每小时 | 把你在钉钉确认页点过「同意」的修改写回并上线 | 无 |
| 每周四 09:30 | 自动写 1 篇新文章（数字/认证必须有事实出处，校验不过自动返修）→ 上线 | 无 |
| 每周一 09:20 | **模板自动升级**（template sync）：把最新版式/脚本同步进本仓库并自动重建发布；客户内容文件永不被覆盖 | 无（想立刻升级可在 Actions 手动 Run workflow） |
| 每次改仓库 | 自动检查代码语法和基础测试 | 无 |

**常用操作：**
- **换页面模板（可选）**：在 `client.config.yaml` 的 `site.theme` 填一个模板名后提交即可，会自动重建。可选：`industrial` 工业实景 / `editorial` 编辑分栏 / `atlas` 硬朗图册 / `showcase` 居中品牌 / `bento` 产品优先 / `spec` 技术规格 / `mono` 极简黑白 / `poster` 深色海报 / `minimal` 留白图文；留空 = 按行业自动选。
- **改公司资料 / 上下架产品**：直接在 GitHub 网页里改 `client.config.yaml`（改公司信息、`facts`、`products` 列表：加产品就加一项，下架产品就把那一项删掉或注释掉，至少保留 2 个），点 **Commit changes** 提交到 `main` 即可 —— 仓库会自动触发「client setup」重新生成并发布（约 5–8 分钟，已写好的文章不会丢），不用手动点。也可以把这张表交给 WorkBuddy，让它帮你改。
- **换图 / 加图**：往 `content/materials/` 上传图片并 Commit，同样会自动重跑初始化。
- **绑定自己的域名（自动）**：先把域名接入 Cloudflare（Cloudflare 控制台 → 添加站点 → 填域名 → 选 Free → 到注册商把 NS 改成 Cloudflare 给的两个地址，等状态变 Active）→ 然后 Actions → **bind domain** → Run workflow → 填域名（如 `www.yourbrand.com`）。工作流会自动建 DNS、把域名加到 Pages 自定义域名、改好 `site.domain`、刷新 Google 验证标签，并自动重跑「client setup」发布到新域名。域名生效需几分钟到几十分钟，期间网页可能短暂打不开，属于正常。
  - 手工方式：Cloudflare → Workers & Pages → 你的 Pages 项目 → Custom domains 添加域名；再把 `client.config.yaml` 的 `site.domain` 改成你的域名并提交，同样会自动重跑。
- **手动补跑一次发布**：Actions → **daily publish** → Run workflow。
- **手动写一篇**：Actions → **content factory** → Run workflow（`topic` 保持 `auto` 即可；`website_url` 填客户官网会先更新事实库）。
- **忘了后台地址**：打开仓库 `state/infra.json` 里的 `ops_base_url`，后面加 `/admin`。
- **遇到问题 / 想让 agent 帮你改**：把仓库拉到本地，用 WorkBuddy 打开这个仓库文件夹——技能 `site-factory-ops` 已内置在 `.workbuddy/skills/` 里会自动生效；对它说「我是 Site Factory 客户，帮我改 xxx / 查 xxx」并附上仓库地址即可。它只会在**你本人已登录的** GitHub / Cloudflare / Google 账号里操作；需要登录或付款时会停下来让你自己来，不会索要密码或密钥。不用 WorkBuddy 的话，其他 agent 也可以直接读根目录的 `AGENTS.md`（入口速查）和 `.workbuddy/skills/site-factory-ops/SKILL.md`（完整剧本）照着做。

---

## 重要提醒（请务必遵守）

1. **不要编造**：交期、产能、认证、数字、客户名必须真实；所有内容都来自你填写的 `client.config.yaml` 和上传资料。
2. **不要用别人的图**：只用自有工厂/产品实拍和自有 Logo。
3. **不要把密钥写进文件**：密钥只放 GitHub 的 Secrets；不要贴在 issues、README、聊天记录里。
4. **不要用外挂批量做外链**：本站点不做批量外链/买链接；优先把内容和收录做好。
5. **流量预期**：新站被 Google 收录通常要几天到几周，自然流量一般 3–6 个月起量；我们不承诺排名、流量或询盘数量。
6. 第一次用建议先用 `pages.dev` 测试地址跑通，确认没问题再绑正式域名。
7. **账号安全**：GitHub、Google、Cloudflare 建议都开两步验证；运营后台的管理密钥只自己保存，别发到群里；钉钉里的确认链接带 token，只自己点。怀疑后台密钥泄露：到仓库 Settings → Secrets 换一个新的 `OPS_ADMIN_KEY`，再重跑一次 `client setup`。
8. **仓库保持私有**：不要把仓库改成公开，也不要把陌生人加为 Collaborator。知道站点名字或网址并不能改你的站——修改权限只来自你本人登录账号后的授权。

- **同一个域名下再开其它语言（进阶，可选）**：这是「单域名 + 语言子目录」模式，现在可以全自动完成。做法：在 `client.config.yaml` 的 `site` 段加 `languages: [vi-VN]`（想指定子目录就写 `{ lang: vi-VN, base_path: /vi-vn/ }`），并在 GitHub Secrets 里加 `XINGHE_API_KEY`（星核广场 Key）；重新跑「客户站一键初始化」，AI 会自动把术语、产品文案、站点文案翻译并本地化成该语言（先过规则校验），登记子语言站点、生成子站模板与事实库。以后想再加语言，改一下 `languages` 重跑初始化，或直接在仓库里跑 `node scripts/add_language.mjs --lang th-TH`。想在上线前人工过目时，把 `site.language_review` 设为 `true`——先只生成语言包草案（`content/languages/<语言>.json`）供你确认，确认后改回 `false` 再跑一次即可。生成的语言包有缓存，重跑不会重复扣费。AI 生成失败不影响主站点。另外，每天 AI 写完的文章会先过一道**免费事实核对**（正文里的数字/认证必须能在你的资料里找到，编造会直接拦下），然后按风险送 AI 审校：新站点前几篇「门面」文章和每周第一篇会由另一家模型（Gemini）挑错并自动修复，审校发现问题修不好时会保留原稿并记录提醒你人工看一眼。想全量审就设 `site` 或环境变量 `REVIEW_MODE=full`，想关掉设 `off`（默认智能档）。**建站/重建完成后**还会自动用 Gemini 4（`gem-4-neon`）对成品页面做一次上线复检：检查错别字/翻译腔、术语前后不一致、非目标语言残留、模板占位符等，结果写进 `state/post_build_review.json` 与 `state/post_build_review.md`（Actions 摘要和开通页结果卡都能看到）；用仓库 Secret `XINGHE_API_KEY`（开通页填的星核 Key 会自动写入；没配自动跳过，不阻塞上线，也不改稿）。

---

## 遇到问题先看这里

| 日志/现象 | 原因 | 怎么办 |
|---|---|---|
| 配置体检提示「GitHub Secret 缺少 XXX」 | 对应 Secret 没加或名字打错 | 按上面第 4 步补上（注意大小写完全一致） |
| 「还没找到可用的首屏主视觉图」 | 没上传图，或图片太小/太窄（<1200×480 或 <16KB） | 往 `content/materials/` 传一张横版实拍大图再跑 |
| 「Cloudflare Token 权限不够或无效」 | API Token 权限没勾全 | 重新建 Token，按 A 步骤勾 4 条权限 |
| 「星核广场 API Key 还没填 / 无效」或复检、生图没跑 | `XINGHE_API_KEY` 没配、复制不完整，或星核账号余额不足 | 到 https://nnn.lk888.ai/ 控制台复制 / 新建 Key，填到仓库 Settings → Secrets 的 `XINGHE_API_KEY`；确认账号有余额 |
| 自定义域名打不开 / 拨测未通过 | 域名还没绑定、DNS 没生效，或域名没接入 Cloudflare | 建议直接跑 Actions → **bind domain**；若报「还没接入 Cloudflare」，先到 Cloudflare 添加站点并改注册商 NS；没绑好前可把 `site.domain` 清空先用 pages.dev |
| 绑定域名提示「Cloudflare Token 权限不够」 | Token 缺 Zone → DNS:Edit 权限（或域名在别的 Cloudflare 账号下） | 重新建 Token 时在 Zone 权限里加上对应域名的 DNS:Edit；或先把这个域名的 DNS 放到当前账号 |
| 改了 `client.config.yaml` 没有自动重跑 | 首次初始化还没完成，或改的不是 `main` 分支 | 首次请先跑一次「client setup」；以后提交到 `main` 会自动触发（Actions 里的 **apply changes**） |
| 初始化步骤「执行失败」 | 看日志最后 5 行中文提示，通常是配置表还有空项 | 按提示补 `client.config.yaml` 后重跑 |
| 周报/写稿没运行 | 没连接 Google（`GOOGLE_CREDENTIALS_JSON` / `GSC_SERVICE_ACCOUNT_JSON` 都为空）/ 没配 `XINGHE_API_KEY`（写稿与 SEO 也走星核 Key） | 想开启就补对应 Secret，或重新走开通页连接 Google，下次定时自动生效 |

有需要帮忙：把这次 Actions 运行链接发给服务方即可。
