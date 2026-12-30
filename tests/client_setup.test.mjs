import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateConfig, checkEnv, pickSubdirectorySites, walkMaterialFiles } from "../scripts/client_setup.mjs";
import { computeContext } from "../scripts/ci_prepare.mjs";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function validConfig() {
  return {
    version: 1,
    site: {
      id: "acme-mx",
      name: "ACME Soluciones Industriales",
      brand: "ACME",
      lang: "es-MX",
      domain: "",
      project: "acme-site",
      industry: "auto",
      sector: "bombas y filtración industrial",
      product: "bombas industriales",
      market: "plantas de agua en México",
      origin: "Monterrey, México",
      years: 12,
      email: "ventas@acme.com",
      phone: "",
      primary_color: "#127bbf",
      accent_color: "#12b287",
    },
    facts: {
      lead_time: "15–30 días",
      capacity: "200+ proyectos",
      certification: "ISO 9001",
      response: "24 h",
    },
    website_url: "",
    company: {
      name_zh: "",
      name_en: "ACME Soluciones Industriales S.A. de C.V.",
      location: "Monterrey, Nuevo León",
      founded: "2012",
      employees: "50-100",
      certifications: ["ISO 9001"],
      strengths: ["Fábrica propia", "12 años de experiencia"],
    },
    ga4: { measurement_id: "", property_id: "" },
    products: [
      {
        sku: "bomba-centrifuga",
        name: "Bomba centrífuga industrial",
        name_en: "Industrial centrifugal pump",
        tag: "Alta eficiencia",
        bullets: ["Caudal: hasta 200 m³/h", "Presión: hasta 16 bar"],
        image: "",
        cta: "Solicitar cotización →",
      },
      {
        sku: "sistema-filtracion",
        name: "Sistema de filtración industrial",
        name_en: "Industrial filtration system",
        tag: "A medida",
        bullets: ["Filtración 5–100 μm"],
        image: "",
        cta: "",
      },
    ],
    glossary: [{ anchor: "bomba centrífuga", en: "centrifugal pump", "es-MX": "bomba centrífuga" }],
  };
}

test("validateConfig: 填好的配置零错误（未填域名仅提醒），并整理出干净对象", () => {
  const cfg = validConfig();
  const { errors, warnings, clean } = validateConfig(cfg, { root: "/tmp/client", images: ["hero.jpg"] });
  assert.deepEqual(errors, []);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes("site.domain 留空"), "没填域名只给不阻塞的提醒");
  assert.equal(clean.site.id, "acme-mx");
  assert.equal(clean.site.domain, "acme-site.pages.dev", "没填域名时先用 pages.dev");
  assert.equal(clean.site.customDomain, "");
  assert.equal(clean.site.primary, "#127bbf");
  assert.equal(clean.company.name_en, "ACME Soluciones Industriales S.A. de C.V.");
  assert.equal(clean.company.location, "Monterrey, Nuevo León");
  assert.deepEqual(clean.company.certifications, ["ISO 9001"]);
  assert.equal(clean.products.length, 2);
  assert.equal(clean.products[1].name_en, "Industrial filtration system");
  assert.equal(clean.glossary.length, 1);
  assert.equal(clean.ga4.measurement_id, "");
});

test("validateConfig: 空配置会用中文逐条说清缺什么，不抛异常", () => {
  const { errors, warnings } = validateConfig({}, { root: "/tmp/client", images: [] });
  const all = errors.join("\n");
  for (const keyword of ["site.id", "site.brand", "site.name", "site.lang", "site.project", "facts.lead_time", "facts.capacity", "facts.certification", "facts.response", "products 至少填 2 个"]) {
    assert.ok(all.includes(keyword), `应提示缺少 ${keyword}`);
  }
  assert.ok(errors.some((e) => e.includes("content/materials/")), "没图片时提示上传图片");
  assert.ok(warnings.some((w) => w.includes("site.domain 留空")), "没域名时给出不阻塞的提醒");
});

test("validateConfig: 格式不对时给出可照着改的提示", () => {
  const cfg = validConfig();
  cfg.site.id = "Acme_MX"; // 大写+下划线
  cfg.site.lang = "xx-XX";
  cfg.site.domain = "not a domain";
  cfg.site.project = "-bad";
  cfg.site.years = 0;
  cfg.site.email = "bad-email";
  cfg.products[1].sku = "bomba-centrifuga"; // 重复
  cfg.products[1].bullets = [];
  const { errors } = validateConfig(cfg, { root: "/tmp/client", images: ["hero.jpg"] });
  const all = errors.join("\n");
  assert.match(all, /site\.id 格式不对/);
  assert.match(all, /目前只支持以下 \d+ 种语言/);
  assert.match(all, /site\.domain 格式不对/);
  assert.match(all, /site\.project 格式不对/);
  assert.match(all, /site\.years 必须是大于 0 的数字/);
  assert.match(all, /site\.email 邮箱格式不对/);
  assert.match(all, /sku 重复/);
  assert.match(all, /缺 bullets/);
});

test("validateConfig: site.industry 支持内置骨架名（含 oem-odm-manufacturing），非法值列出可选项", () => {
  const withIndustry = (industry) => {
    const cfg = validConfig();
    cfg.site.industry = industry;
    return validateConfig(cfg, { root: "/tmp/client", images: ["hero.jpg"] });
  };
  for (const id of ["auto", "industrial-equipment", "logistics-manufacturing", "oem-odm-manufacturing"]) {
    assert.deepEqual(withIndustry(id).errors, [], `${id} 应通过校验`);
  }
  const bad = withIndustry("space-elevator").errors.find((e) => e.includes("site.industry"));
  assert.ok(bad, "非法行业应报错");
  for (const id of ["auto", "industrial-equipment", "logistics-manufacturing", "oem-odm-manufacturing"]) {
    assert.ok(bad.includes(id), `错误提示应列出可选值 ${id}`);
  }
});

test("validateConfig: 自定义域名原样保留，图片有上传时不再报缺图", () => {
  const cfg = validConfig();
  cfg.site.domain = "https://www.ACME-industrial.com/";
  cfg.products[0].image = "producto-1.jpg";
  const { errors, clean } = validateConfig(cfg, { root: "/tmp/client", images: ["producto-1.jpg", "hero.jpg"] });
  assert.deepEqual(errors, []);
  assert.equal(clean.site.domain, "www.acme-industrial.com");
  assert.equal(clean.site.customDomain, "www.acme-industrial.com");
  assert.equal(clean.products[0].image, "producto-1.jpg");
});

test("checkEnv: 必需的 Secret 缺失/太短会报错，选填缺失只提醒", () => {
  const bad = checkEnv({});
  assert.ok(bad.errors.some((e) => e.includes("CLOUDFLARE_API_TOKEN")));
  assert.ok(bad.errors.some((e) => e.includes("CLOUDFLARE_ACCOUNT_ID")));
  assert.ok(bad.errors.some((e) => e.includes("OPS_ADMIN_KEY")));
  assert.ok(bad.warnings.some((w) => w.includes("XINGHE_API_KEY")));
  assert.ok(bad.warnings.some((w) => w.includes("GSC_SERVICE_ACCOUNT_JSON")));
  assert.ok(bad.warnings.some((w) => w.includes("DINGTALK_WEBHOOK_URL")));

  const short = checkEnv({ CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a", OPS_ADMIN_KEY: "short" });
  assert.ok(short.errors.some((e) => e.includes("OPS_ADMIN_KEY 太短")));

  const badGsc = checkEnv({
    CLOUDFLARE_API_TOKEN: "t",
    CLOUDFLARE_ACCOUNT_ID: "a",
    OPS_ADMIN_KEY: "0123456789abcdef",
    GSC_SERVICE_ACCOUNT_JSON: "not-json",
  });
  assert.ok(badGsc.errors.some((e) => e.includes("GSC_SERVICE_ACCOUNT_JSON 不是有效")));
});

test("checkEnv: 全部配好时零错误；带合法 GSC JSON 不报警", () => {
  const gsc = JSON.stringify({ client_email: "bot@proj.iam.gserviceaccount.com", private_key: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n" });
  const good = checkEnv({
    CLOUDFLARE_API_TOKEN: "token",
    CLOUDFLARE_ACCOUNT_ID: "account",
    OPS_ADMIN_KEY: "0123456789abcdef01234567",
    XINGHE_API_KEY: "sk-xxx",
    GSC_SERVICE_ACCOUNT_JSON: gsc,
    DINGTALK_WEBHOOK_URL: "https://oapi.dingtalk.com/robot/send?access_token=x",
  });
  assert.deepEqual(good.errors, []);
  assert.deepEqual(good.warnings, []);
});

test("validateConfig: 产品 status 透传（hidden=下架），非法值报错并回落 active", () => {
  const cfg = validConfig();
  cfg.products[0].status = "hidden";
  cfg.products[1].status = "paused";
  const result = validateConfig(cfg, { root: null });
  assert.deepEqual(result.errors.filter((e) => e.includes("status")), [
    'products 第 2 项（Sistema de filtración industrial）status 只能是 active / hidden / discontinued（hidden=下架）',
  ]);
  assert.equal(result.clean.products[0].status, "hidden");
  assert.equal(result.clean.products[1].status, "active");
  const ok = validateConfig(validConfig(), { root: null });
  assert.equal(ok.clean.products[0].status, "active");
});

test("computeContext: 未初始化时 setup_ready=0，初始化后输出站点/后台/GA4/IndexNow key 文件", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sf-client-ctx-"));
  try {
    const cfg = validConfig();
    cfg.site.project = "acme-site";
    cfg.ga4 = { measurement_id: "G-TEST12345", property_id: "123456" };
    // 只放配置、不放 state/sites：应视为未初始化
    const yaml = await import("yaml");
    await fs.writeFile(path.join(root, "client.config.yaml"), yaml.stringify(cfg), "utf8");
    let ctx = computeContext(root, { INDEXNOW_KEY: "abcdefghijklmnop1234" });
    assert.equal(ctx.setup_ready, "0");
    assert.equal(ctx.site_id, "acme-mx");
    assert.equal(ctx.site_domain, "acme-site.pages.dev");
    assert.equal(ctx.pages_url, "https://acme-site.pages.dev");
    assert.equal(ctx.indexnow_key_file, "", "未初始化不写 key 文件");
    assert.equal(ctx.alert_skip_sites, "");

    // 初始化产物齐备
    await fs.mkdir(path.join(root, "state"), { recursive: true });
    await fs.mkdir(path.join(root, "sites", "acme-mx"), { recursive: true });
    await fs.writeFile(path.join(root, "sites", "acme-mx", "index.html"), "<html></html>", "utf8");
    await fs.writeFile(path.join(root, "state", "setup_complete.json"), JSON.stringify({ site: "acme-mx" }), "utf8");
    await fs.writeFile(
      path.join(root, "state", "infra.json"),
      JSON.stringify({ ops_base_url: "https://acme-site-ops.acme.workers.dev/" }),
      "utf8",
    );
    ctx = computeContext(root, { INDEXNOW_KEY: "abcdefghijklmnop1234" });
    assert.equal(ctx.setup_ready, "1");
    assert.equal(ctx.ops_base_url, "https://acme-site-ops.acme.workers.dev");
    assert.equal(ctx.ops_lead_url, "https://acme-site-ops.acme.workers.dev/lead");
    assert.equal(ctx.ops_metrics_url, "https://acme-site-ops.acme.workers.dev/api/metrics");
    assert.deepEqual(JSON.parse(ctx.ga4_sites_json), { "acme-mx": { propertyId: "123456", measurementId: "G-TEST12345" } });
    assert.equal(ctx.indexnow_key_file, "sites/acme-mx/abcdefghijklmnop1234.txt");
    const keyFile = await fs.readFile(path.join(root, "sites", "acme-mx", "abcdefghijklmnop1234.txt"), "utf8");
    assert.equal(keyFile.trim(), "abcdefghijklmnop1234");

    // 非法 key 不写文件
    const ctxBad = computeContext(root, { INDEXNOW_KEY: "short" });
    assert.equal(ctxBad.indexnow_key_file, "");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("validateConfig: site.languages 校验（支持语言/重复/与主语言相同）", () => {
  const cfg = validConfig();
  cfg.site.languages = ["vi-VN"];
  const ok = validateConfig(cfg, { root: process.cwd(), images: [] });
  assert.equal(ok.errors.some((m) => m.includes("site.languages")), false, ok.errors.join("；"));
  assert.deepEqual(ok.clean.site.languages, [{ lang: "vi-VN" }]);
  assert.equal(ok.clean.site.language_review, false);

  const bad = validateConfig(
    { ...cfg, site: { ...cfg.site, languages: ["xx-XX", "vi-VN", { lang: "vi-VN", base_path: "/bad path/" }, "es-MX"] } },
    { root: process.cwd(), images: [] },
  );
  const joined = bad.errors.join("；");
  assert.match(joined, /xx-XX/);
  assert.match(joined, /重复配置/);
  assert.match(joined, /与默认语言/);
  assert.match(joined, /base_path|子目录|格式不对/);
});

test("pickSubdirectorySites: 只保留同域名同项目的语言子目录站点，避免重跑初始化时丢失多语言配置", () => {
  const primary = {
    id: "acme-mx",
    domain: "www.acme.com",
    base_path: "/",
    deploy: { provider: "cloudflare-pages", project: "acme-site" },
  };
  const kept = pickSubdirectorySites([
    { id: "acme-mx", domain: "www.acme.com", base_path: "/", deploy: { project: "acme-site" } },
    { id: "acme-vn", lang: "vi-VN", domain: "https://WWW.ACME.com/", base_path: "/vi-vn/", deploy: { project: "acme-site" } },
    { id: "acme-es", domain: "www.acme.com", base_path: "/es/", deploy: { project: "other-project" } },
    { id: "other-vn", domain: "www.other.com", base_path: "/vi-vn/", deploy: { project: "acme-site" } },
    { id: "acme-no-base", domain: "www.acme.com", deploy: { project: "acme-site" } },
    { id: "bad id", domain: "www.acme.com", base_path: "/x/", deploy: { project: "acme-site" } },
    null,
  ], primary);
  assert.deepEqual(kept.map((x) => x.id), ["acme-vn"]);
  assert.deepEqual(pickSubdirectorySites(null, primary), []);
  assert.deepEqual(pickSubdirectorySites([{ id: "a", domain: "www.acme.com", base_path: "/a/", deploy: { project: "acme-site" } }], { ...primary, domain: "" }), []);
});

test("walkMaterialFiles: content/materials/assets/ 里的官网抓取图要计入图片体检（回归「没找到任何图片」误报）", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sf-walk-"));
  try {
    // 复刻真实场景：intake 把官网抓取的主视觉图存进 content/materials/assets/，顶层只有业务 PDF
    await fs.mkdir(path.join(root, "content/materials/assets"), { recursive: true });
    await fs.mkdir(path.join(root, "content/materials/.hidden"), { recursive: true });
    await fs.writeFile(path.join(root, "content/materials/kaichuang-products.pdf"), "%pdf");
    await fs.writeFile(path.join(root, "content/materials/assets/web-hero.jpg"), "jpg");
    await fs.writeFile(path.join(root, "content/materials/assets/manifest.json"), "{}");
    await fs.writeFile(path.join(root, "content/materials/.hidden/x.jpg"), "jpg");

    const files = await walkMaterialFiles(path.join(root, "content", "materials"));
    assert.ok(files.includes("kaichuang-products.pdf"));
    assert.ok(files.includes("assets/web-hero.jpg"), "assets 子目录里的官网抓取图必须被扫到");
    assert.ok(files.includes("assets/manifest.json"), "walk 返回全部文件，图片后缀过滤在调用方");
    assert.ok(!files.some((f) => f.startsWith(".hidden/")), "点开头目录跳过");

    // 与 client_setup 主流程一致：按图片后缀过滤后喂给 validateConfig，不应再报「没找到任何图片」
    const images = files.filter((f) => [".jpg", ".jpeg", ".png", ".webp"].includes(path.extname(f).toLowerCase()));
    assert.deepEqual(images, ["assets/web-hero.jpg"]);
    const { errors } = validateConfig(validConfig(), { root, images });
    assert.equal(errors.some((e) => e.includes("没找到任何图片")), false, errors.join("；"));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("client_infra 子域/运营后台失败均降级为警告，网站照常上线", async () => {
  const src = await fs.readFile(path.join(ROOT_DIR, "client-template/scripts/client_infra.mjs"), "utf8");
  assert.ok(!src.includes('explainCfError("开通 workers.dev 子域"'), "subdomain failure must soft-pass, not throw — the site (Pages) does not depend on it");
  assert.ok(src.includes("运营后台将跳过部署，网站照常上线"), "subdomain failure must warn and continue");
  assert.ok(src.includes("Workers Admin"), "warning must cite the Admin requirement from the official docs");
  assert.ok(src.includes("跳过，网站照常上线"), "ops worker deploy failure must skip instead of throwing (write permission is missing on some accounts)");
  assert.ok(src.includes("ops_deploy_ok"), "infra.json must record whether the ops worker was deployed");
  assert.ok(src.includes('ops_base_url: opsBase'), "ops_base_url stays empty when the ops worker was skipped so downstream scripts degrade quietly");
});

test("client_infra 优先使用授权时预建的 workers.dev 子域，工作流透传该 Secret", async () => {
  const infra = await fs.readFile(path.join(ROOT_DIR, "client-template/scripts/client_infra.mjs"), "utf8");
  assert.ok(infra.includes("CF_WORKERS_SUBDOMAIN"), "client_infra must accept the pre-created subdomain via a repo secret");
  assert.ok(infra.includes("使用授权时预建的 workers.dev 子域"), "the preset branch must log and skip all subdomain API calls (the long-lived token may lack that permission)");
  const wf = await fs.readFile(path.join(ROOT_DIR, "client-template/.github/workflows/client-setup.yml"), "utf8");
  assert.ok(wf.includes("CF_WORKERS_SUBDOMAIN: ${{ secrets.CF_WORKERS_SUBDOMAIN }}"), "client-setup workflow must pass the preset subdomain env to client_infra");
});


test("client_setup 写出的 YAML 禁止长值折叠（Python lib_yaml 只认单行）：回归 zjkchb 二次 unexpected indent", async () => {
  // 背景：applyPlan/intake_profile 已改 lineWidth:0，但 client_setup 生成的 profile/glossary/terminology/
  // catalog/sites.config.yaml 同样会被下游 Python 管线用严格单行解析器 lib_yaml.py 读取；
  // yaml 库默认按 80 列把长俄语产品描述折叠成缩进续行 → 首次构建仍报 ValueError: unexpected indent。
  const src = await fs.readFile(path.join(ROOT_DIR, "scripts", "client_setup.mjs"), "utf8");
  const calls = src.split(/\r?\n/).filter((line) => line.includes("stringifyYaml("));
  assert.ok(calls.length >= 7, `expected the known YAML writers to exist, got ${calls.length}`);
  for (const line of calls) {
    assert.ok(line.includes("lineWidth: 0"), `stringifyYaml must disable line folding: ${line.trim()}`);
  }
  const { stringify } = await import("yaml");
  const longRu = "Мембранные модули MBR для очистки сточных вод, глубокая очистка питьевой воды";
  const out = stringify({ i18n: { ru: { tag: longRu } } }, { lineWidth: 0 });
  assert.ok(out.includes(longRu), "long value must stay on one line — folding breaks the Python pipeline parser");
});

test("validateConfig: site.theme 支持已登记模板，非法值明确报错不静默回落", () => {
  const base = validConfig();
  const ok = validateConfig({ ...base, site: { ...base.site, theme: "poster" } }, { root: "/tmp/client", images: ["hero.jpg"] });
  assert.equal(ok.errors.length, 0, ok.errors.join("; "));
  assert.equal(ok.clean.site.theme, "poster");
  const empty = validateConfig(base, { root: "/tmp/client", images: ["hero.jpg"] });
  assert.equal(empty.clean.site.theme, "");
  const bad = validateConfig({ ...base, site: { ...base.site, theme: "fancy" } }, { root: "/tmp/client", images: ["hero.jpg"] });
  assert.ok(bad.errors.some((e) => e.includes("site.theme") && e.includes("poster")), "非法主题必须报错并列出可选项");
});
