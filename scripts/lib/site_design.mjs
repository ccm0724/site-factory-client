/**
 * site_design.mjs — 站点设计系统（设计令牌 + 主题预设 + 页面 CSS）
 *
 * 设计规则（参考 AstroWind / Play Tailwind 等 MIT 开源模板的通用做法，自研实现）：
 *   1. 设计令牌集中：颜色 / 字体 / 圆角 / 间距 / 容器宽度全部走 CSS 变量，模板只引用变量。
 *   2. 主题预设（9 套模板）：同一套语义组件，通过 hero 版式（immersive/split/centered/banner/index/poster/minimal）
 *      与令牌（圆角/字重/衬线/单色/居中/卡片化）差异形成视觉家族，避免站群 footprint，同时都过同一份版式质量规则。
 *   3. 版式约束（由 audit_skeleton.mjs 的 design.* 检查兜底）：
 *      - 首屏 hero：真实工厂/场景大图 + 可读遮罩（immersive）或分立图文（split）；H1 用 clamp 流体字号、text-wrap:balance；
 *      - 关键事实条：等宽分栏、长值自动降字号（is-long），禁止把长句子塞进大数字位撑破卡片；
 *      - 产品目录：固定列数（3/2/1）避免 auto-fill 孤儿拉伸；图片统一 4:3 容器，实拍图 cover、白底抠图 contain；
 *        卡片等高、CTA 底部对齐、标题两行内；
 *      - 优势区不使用产品卡盒子，改为顶部线 + 编号的编辑式分栏，避免"一页全是圆角卡片"的模板味；
 *      - RTL / 移动端 / 减少动效偏好都有对应规则。
 */

export const THEMES = {
  industrial: {
    id: "industrial",
    label: "工业实景（全幅主视觉 + 左对齐编辑版式）",
    hero: "immersive",
    radius: "10px",
    headingWeight: 700,
    kickerStyle: "rule",
    bestFor: "装备制造 / 重工 / 工厂型出口商",
  },
  editorial: {
    id: "editorial",
    label: "编辑分栏（左文右图主视觉 + 浅色底）",
    hero: "split",
    radius: "8px",
    headingWeight: 700,
    kickerStyle: "rule",
    bestFor: "物流 / 流程服务 / 方案型供应商",
  },
  atlas: {
    id: "atlas",
    label: "硬朗图册（全幅主视觉 + 小圆角 + 粗标题）",
    hero: "immersive",
    radius: "3px",
    headingWeight: 800,
    kickerStyle: "rule",
    bestFor: "OEM / ODM / 多品类目录",
  },
  showcase: {
    id: "showcase",
    label: "居中品牌（居中大标题 + 背景大图 + 居中栏目标题）",
    hero: "centered",
    radius: "16px",
    headingWeight: 700,
    kickerStyle: "rule",
    center: true,
    bestFor: "品牌出海 / 新能源 / 消费电子 / 想突出品牌调性的独立站",
  },
  bento: {
    id: "bento",
    label: "产品优先（紧凑主视觉 + 紧接产品目录 + 卡片式优势块）",
    hero: "banner",
    radius: "16px",
    headingWeight: 650,
    kickerStyle: "rule",
    boxedPillars: true,
    bestFor: "多 SKU 目录型独立站（产品是主角，首屏就能看到目录）",
  },
  spec: {
    id: "spec",
    label: "技术规格（索引式首屏 + 标签徽标 + 直角参数感）",
    hero: "index",
    radius: "2px",
    headingWeight: 700,
    kickerStyle: "chip",
    tabular: true,
    bestFor: "机械零部件 / 仪器仪表 / 工业耗材（采购看型号、参数、认证）",
  },
  mono: {
    id: "mono",
    label: "极简黑白（衬线标题 + 零圆角 + 单色去彩色）",
    hero: "split",
    radius: "0px",
    headingWeight: 600,
    kickerStyle: "rule",
    tone: "mono",
    headingFont: "serif",
    bestFor: "高端材料 / 包装印刷 / 设计驱动型工厂",
  },
  poster: {
    id: "poster",
    label: "深色海报（深底超大标题 + 强调色块 + 海报构图）",
    hero: "poster",
    radius: "0px",
    headingWeight: 800,
    kickerStyle: "rule",
    poster: true,
    bestFor: "新品牌 / 科技感产品 / 想与传统工厂站拉开差距的独立站",
  },
  minimal: {
    id: "minimal",
    label: "留白图文（标题先行 + 下方通栏实景图）",
    hero: "minimal",
    radius: "12px",
    headingWeight: 700,
    kickerStyle: "rule",
    bestFor: "研发/方案型制造商、软件+硬件结合、内容为主的独立站",
  },
};

/** 双栏主视觉的 hero 类型（共用 split 风格 DOM：wrap.hero-grid > hero-copy + hero-media） */
export const TWO_COL_HEROES = ["split", "banner", "index", "poster"];

export function resolveTheme(name) {
  const key = String(name || "").trim().toLowerCase();
  return THEMES[key] || THEMES.industrial;
}

/* ------------------------------------------------------------------ */
/* Color helpers (no deps)                                             */
/* ------------------------------------------------------------------ */

function parseHex(hex) {
  const value = String(hex || "").replace("#", "");
  if (!/^[0-9a-fA-F]{6}$/.test(value)) return null;
  return {
    r: parseInt(value.slice(0, 2), 16),
    g: parseInt(value.slice(2, 4), 16),
    b: parseInt(value.slice(4, 6), 16),
  };
}

function toHex({ r, g, b }) {
  const channel = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${channel(r)}${channel(g)}${channel(b)}`;
}

export function mixHex(a, b, weight) {
  const ca = parseHex(a);
  const cb = parseHex(b);
  if (!ca || !cb) return a;
  const w = Math.max(0, Math.min(1, weight));
  return toHex({
    r: ca.r + (cb.r - ca.r) * w,
    g: ca.g + (cb.g - ca.g) * w,
    b: ca.b + (cb.b - ca.b) * w,
  });
}

function rgba(hex, alpha) {
  const c = parseHex(hex);
  if (!c) return `rgba(0,0,0,${alpha})`;
  return `rgba(${c.r},${c.g},${c.b},${alpha})`;
}

export function themeTokens({ primary = "#127bbf", accent = "#12b287", theme = "industrial" } = {}) {
  const preset = resolveTheme(theme);
  // mono 模板刻意去彩色：品牌色统一为近黑，避免客户填的蓝色破坏黑白极简调性
  const mono = preset.tone === "mono";
  const basePrimary = mono ? "#23282d" : primary;
  const baseAccent = mono ? "#111417" : accent;
  return {
    theme: preset.id,
    primary: basePrimary,
    accent: baseAccent,
    brandInk: mixHex(basePrimary, "#06131b", mono ? 0.15 : 0.45),
    brandSoft: mixHex(basePrimary, "#ffffff", 0.86),
    accentInk: mixHex(baseAccent, "#06131b", 0.35),
    radius: preset.radius,
    headingWeight: preset.headingWeight,
    headingFont: preset.headingFont === "serif"
      ? 'Georgia,"Times New Roman","Noto Serif","Source Han Serif SC",serif'
      : "var(--font)",
  };
}

/** 按主题的 hero 类型生成对应的主视觉版式 CSS（只输出当前主题需要的那一套，控制页面体积） */
function heroVariantCss(preset) {
  const twoColBase = (name) => `
  .hero--${name}{overflow:hidden}
  .hero--${name} .hero-grid{display:grid;grid-template-columns:minmax(0,1.02fr) minmax(0,.98fr);gap:clamp(28px,4.5vw,60px);align-items:center}
  .hero--${name} .hero-bg{position:static;width:100%;height:100%;object-fit:cover;display:block}
  .hero--${name} .kicker::before{background:var(--brand)}
  @media(max-width:900px){.hero--${name} .hero-grid{grid-template-columns:1fr}.hero--${name} .hero-bg{min-height:240px;max-height:360px}.hero--${name} .hero-media{order:-1}}
`;
  switch (preset.hero) {
    case "split":
      return `${twoColBase("split")}
  .hero--split{background:var(--surface);color:var(--ink);padding:clamp(38px,5.5vw,72px) 0;border-bottom:1px solid var(--line)}
  .hero--split .hero-bg{min-height:380px;max-height:560px;border-radius:var(--radius)}
  .hero--split .kicker{color:var(--brand);letter-spacing:.14em}
  .hero--split h1{color:var(--ink)}
  .hero--split p{color:var(--muted)}
  .hero--split .btn-ghost{border-color:var(--line-strong);color:var(--ink)}
  .hero--split .btn-ghost:hover{border-color:var(--ink)}`;
    case "banner":
      return `${twoColBase("banner")}
  .hero--banner{background:var(--surface);color:var(--ink);padding:clamp(26px,3.8vw,52px) 0;border-bottom:1px solid var(--line)}
  .hero--banner .hero-grid{grid-template-columns:minmax(0,1.08fr) minmax(0,.92fr)}
  .hero--banner .hero-copy{max-width:640px}
  .hero--banner .hero-bg{min-height:280px;max-height:420px;border-radius:var(--radius);box-shadow:var(--shadow-1)}
  .hero--banner .kicker{color:var(--brand);letter-spacing:.14em}
  .hero--banner h1{color:var(--ink);font-size:clamp(1.85rem,3.8vw,2.95rem)}
  .hero--banner p{color:var(--muted);font-size:clamp(15px,1.2vw,17px);margin-bottom:22px}
  .hero--banner .btn-ghost{border-color:var(--line-strong);color:var(--ink)}
  .hero--banner .btn-ghost:hover{border-color:var(--ink)}`;
    case "index":
      return `${twoColBase("index")}
  .hero--index{background:var(--paper);color:var(--ink);padding:clamp(32px,4.6vw,62px) 0;border-bottom:1px solid var(--line)}
  .hero--index .hero-grid{grid-template-columns:minmax(0,.96fr) minmax(0,1.04fr)}
  .hero--index .hero-bg{min-height:320px;max-height:480px;border-radius:var(--radius);border:1px solid var(--line)}
  .hero--index .kicker{color:var(--brand-ink);background:var(--brand-soft);padding:6px 12px;border-radius:2px;letter-spacing:.12em}
  .hero--index .kicker::before{display:none}
  .hero--index h1{color:var(--ink);letter-spacing:-.012em}
  .hero--index p{color:var(--muted)}
  .hero--index .btn-ghost{border-color:var(--line-strong);color:var(--ink)}
  .hero--index .btn-ghost:hover{border-color:var(--ink)}`;
    case "poster":
      return `${twoColBase("poster")}
  .hero--poster{background:var(--ink);color:#fff;padding:clamp(40px,5.6vw,80px) 0}
  .hero--poster .hero-grid{grid-template-columns:minmax(0,1.08fr) minmax(0,.92fr)}
  .hero--poster .hero-media{position:relative;padding:0 14px 14px 0}
  .hero--poster .hero-media::before{content:"";position:absolute;right:0;bottom:0;width:58%;height:38%;background:var(--accent);z-index:0}
  .hero--poster .hero-bg{position:relative;z-index:1;min-height:360px;max-height:540px;border-radius:0}
  .hero--poster .kicker{color:rgba(255,255,255,.86)}
  .hero--poster .kicker::before{background:var(--accent)}
  .hero--poster h1{color:#fff;font-size:clamp(2.15rem,5vw,3.95rem);letter-spacing:-.03em}
  .hero--poster p{color:rgba(255,255,255,.78)}
  .hero--poster .btn-ghost{border-color:rgba(255,255,255,.42);color:#fff}
  .hero--poster .btn-ghost:hover{border-color:#fff}`;
    case "centered":
      return `
  .hero--centered{min-height:clamp(460px,62vh,640px);display:flex;align-items:center;color:#fff;background:#0c1a22;text-align:center}
  .hero--centered .hero-bg{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;object-position:center;z-index:0}
  .hero--centered::before{content:"";position:absolute;inset:0;z-index:1;background:radial-gradient(ellipse at 50% 45%,rgba(7,17,23,.4) 0%,rgba(7,17,23,.8) 100%)}
  .hero--centered .wrap{position:relative;z-index:2;width:100%;padding-top:clamp(84px,10vw,130px);padding-bottom:clamp(60px,7vw,96px)}
  .hero--centered .hero-copy{margin:0 auto;max-width:860px}
  .hero--centered .kicker{justify-content:center;color:rgba(255,255,255,.86)}
  .hero--centered .kicker::before{background:var(--accent)}
  .hero--centered h1{color:#fff;font-size:clamp(2.05rem,4.8vw,3.8rem)}
  .hero--centered p{color:rgba(255,255,255,.85);margin-left:auto;margin-right:auto;max-width:660px}
  .hero--centered .btns{justify-content:center}
  @media(max-width:640px){.hero--centered{min-height:420px}}`;
    case "minimal":
      return `
  .hero--minimal{background:var(--paper);color:var(--ink);padding:clamp(48px,6.5vw,92px) 0 clamp(30px,4vw,44px)}
  .hero--minimal .hero-copy{max-width:820px}
  .hero--minimal .kicker{color:var(--brand)}
  .hero--minimal .kicker::before{background:var(--brand)}
  .hero--minimal h1{color:var(--ink);font-size:clamp(2rem,4.3vw,3.35rem)}
  .hero--minimal p{color:var(--muted)}
  .hero--minimal .btn-ghost{border-color:var(--line-strong);color:var(--ink)}
  .hero--minimal .btn-ghost:hover{border-color:var(--ink)}
  .hero--minimal .hero-strip{padding-top:0;padding-bottom:0}
  .hero--minimal .hero-bg{position:static;display:block;width:100%;height:clamp(220px,30vw,400px);object-fit:cover;border-radius:var(--radius);margin-top:clamp(26px,3.6vw,42px)}`;
    default:
      return "";
  }
}

/** 主题级版式差异（只影响版式细节，不改内容结构） */
function themeTweakCss(preset) {
  const rules = [];
  if (preset.center) {
    rules.push(`.sec-head{margin-left:auto;margin-right:auto;text-align:center}
  .sec-head .kicker{justify-content:center}
  .sec-head p{margin-left:auto;margin-right:auto}
  .faq{margin:0 auto}`);
  }
  if (preset.boxedPillars) {
    rules.push(`.pillars{gap:18px}
  .pillar{background:var(--paper);border:1px solid var(--line);border-top:2px solid var(--ink);border-radius:var(--radius);padding:22px 22px 24px}`);
  }
  if (preset.tabular) {
    rules.push(`.stat b,.pillar .num,.svc .num,.step .num{font-variant-numeric:tabular-nums}
  .prod{border-top:2px solid var(--ink)}`);
  }
  if (preset.poster) {
    rules.push(`.cinfo{background:var(--brand-ink)}
  .pillar{border-top-color:var(--accent)}`);
  }
  if (preset.tone === "mono") {
    rules.push(`.prod .tag{color:var(--ink)}
  .sec-head .kicker{color:var(--ink)}`);
  }
  return rules.length ? `\n  ${rules.join("\n  ")}\n` : "";
}

export function renderSiteCss({ primary = "#127bbf", accent = "#12b287", theme = "industrial" } = {}) {
  const t = themeTokens({ primary, accent, theme });
  const preset = resolveTheme(theme);
  return `
  :root{
    --ink:#0c1a22;--ink-2:#1d303c;--muted:#5a6c78;--line:#dde5e9;--line-strong:#c3cfd6;
    --paper:#ffffff;--surface:#f4f6f8;--surface-2:#eaeff2;
    --brand:${t.primary};--brand-ink:${t.brandInk};--brand-soft:${t.brandSoft};
    --accent:${t.accent};--accent-ink:${t.accentInk};
    --radius:${t.radius};--radius-sm:6px;--radius-pill:999px;
    --wrap:1200px;--pad:clamp(18px,4vw,40px);--section:clamp(54px,7.5vw,100px);
    --font:"Inter","Segoe UI",system-ui,-apple-system,"Helvetica Neue",Arial,"Noto Sans",sans-serif;
    --hweight:${t.headingWeight};
    --hfont:${t.headingFont};
    --shadow-1:0 1px 2px rgba(12,26,34,.04),0 10px 30px -18px rgba(12,26,34,.22);
  }
  *{margin:0;padding:0;box-sizing:border-box}
  html{scroll-behavior:smooth;-webkit-text-size-adjust:100%}
  body{font-family:var(--font);background:var(--paper);color:var(--ink);line-height:1.65;font-size:16px;font-synthesis-weight:none}
  img{max-width:100%}
  a{color:var(--brand-ink)}
  .hero h1,.sec-head h2,.pillar h3,.prod h3,.svc h3,.step h3,.cinfo h3,.stat b,.logo b{font-family:var(--hfont)}
  :focus-visible{outline:2px solid var(--accent);outline-offset:3px}
  .wrap{max-width:var(--wrap);margin:0 auto;padding:0 var(--pad)}

  /* Header */
  header.nav{background:rgba(255,255,255,.94);backdrop-filter:saturate(1.4) blur(8px);border-bottom:1px solid var(--line);position:sticky;top:0;z-index:60}
  .nav .wrap{display:flex;align-items:center;justify-content:space-between;gap:18px;min-height:70px;padding-top:10px;padding-bottom:10px;flex-wrap:wrap}
  .logo{display:flex;align-items:center;gap:12px;text-decoration:none;color:var(--ink);min-width:0}
  .logo .mark{flex:0 0 auto;width:38px;height:38px;border-radius:8px;background:var(--brand-ink);color:#fff;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:14px;letter-spacing:.02em}
  .logo b{display:block;font-size:16.5px;line-height:1.2;letter-spacing:-.01em;color:var(--ink)}
  .logo small{display:block;font-size:11.5px;color:var(--muted);font-weight:400;margin-top:2px;max-width:280px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  nav.menu{display:flex;gap:26px;flex-wrap:wrap;align-items:center}
  nav.menu a{text-decoration:none;color:var(--ink-2);font-size:14.5px;font-weight:500;white-space:nowrap}
  nav.menu a:hover{color:var(--brand)}
  nav.menu a.nav-cta{background:var(--accent);color:#fff !important;padding:10px 20px;border-radius:8px;font-weight:650;font-size:14px}
  nav.menu a.nav-cta:hover{background:var(--accent-ink)}
  .lang-switch{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
  .lang-switch a{display:inline-block;font-size:11.5px;font-weight:700;letter-spacing:.05em;text-decoration:none;color:var(--ink-2);border:1px solid var(--line);border-radius:999px;padding:4px 9px;line-height:1.2}
  .lang-switch a:hover{border-color:var(--brand);color:var(--brand)}
  .lang-switch a[aria-current="true"]{background:var(--brand);border-color:var(--brand);color:#fff}

  /* Buttons */
  .btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;text-decoration:none;padding:14px 26px;border-radius:8px;font-weight:650;font-size:15px;line-height:1;border:1px solid transparent;transition:background .18s ease,border-color .18s ease,transform .18s ease}
  .btn:hover{transform:translateY(-1px)}
  .btn-primary{background:var(--accent);color:#fff}
  .btn-primary:hover{background:var(--accent-ink)}
  .btn-ghost{border-color:rgba(255,255,255,.5);color:#fff}

  /* Hero (immersive default) */
  .hero{position:relative;overflow:hidden}
  .hero--immersive{min-height:clamp(500px,72vh,730px);display:flex;align-items:flex-end;color:#fff;background:#0c1a22}
  .hero--immersive .hero-bg{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;object-position:center;z-index:0}
  .hero--immersive::before{content:"";position:absolute;inset:0;z-index:1;background:linear-gradient(180deg,rgba(7,17,23,.22) 0%,rgba(7,17,23,.5) 48%,rgba(7,17,23,.9) 100%)}
  .hero--immersive .wrap{position:relative;z-index:2;width:100%;padding-top:clamp(120px,16vw,180px);padding-bottom:clamp(44px,6.5vw,84px)}
  .hero--immersive .kicker{color:rgba(255,255,255,.86)}
  .hero--immersive .kicker::before{background:var(--accent)}
  .hero--immersive h1{color:#fff}
  .hero--immersive p{color:rgba(255,255,255,.84)}
  .hero .hero-copy{max-width:740px}
  .hero .kicker{display:inline-flex;align-items:center;gap:10px;font-size:12px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;margin-bottom:16px}
  .hero .kicker::before{content:"";width:26px;height:2px;flex:0 0 auto;background:currentColor;opacity:.85}
  .hero h1{font-size:clamp(2rem,4.6vw,3.55rem);line-height:1.08;letter-spacing:-.022em;font-weight:var(--hweight);margin-bottom:16px;text-wrap:balance;overflow-wrap:anywhere}
  .hero p{max-width:620px;font-size:clamp(15.5px,1.35vw,18px);line-height:1.65;margin-bottom:28px;text-wrap:pretty}
  .hero .btns{display:flex;gap:12px;flex-wrap:wrap}
  ${heroVariantCss(preset)}

  /* Trust strip */
  .stats{background:var(--paper);border-bottom:1px solid var(--line);margin-top:0;position:relative;z-index:2}
  .stats .wrap{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));padding-top:0;padding-bottom:0}
  .stat{padding:26px 24px 24px;border-left:1px solid var(--line);min-width:0}
  .stat:first-child{border-left:0;padding-left:0}
  .stat b{display:block;font-size:clamp(1.45rem,2vw,2rem);line-height:1.14;letter-spacing:-.02em;color:var(--ink);font-weight:var(--hweight);overflow-wrap:anywhere;text-wrap:balance}
  .stat b.is-long{font-size:clamp(1.05rem,1.3vw,1.22rem);line-height:1.35;font-weight:650;letter-spacing:0}
  .stat span{display:block;margin-top:7px;font-size:13.5px;line-height:1.5;color:var(--muted)}
  .stats.stats-inline{margin-top:0;border-bottom:0;background:var(--ink)}
  .stats.stats-inline .stat{border-color:rgba(255,255,255,.14)}
  .stats.stats-inline .stat b{color:#fff}
  .stats.stats-inline .stat span{color:rgba(255,255,255,.66)}

  /* Sections */
  section{padding:var(--section) 0}
  .sec-head{margin-bottom:clamp(28px,4vw,46px);max-width:760px}
  .sec-head .kicker{display:inline-flex;align-items:center;gap:10px;font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:var(--brand);font-weight:700;margin-bottom:12px;background:none;padding:0;border-radius:0}
  .sec-head .kicker::before{content:"";width:24px;height:2px;background:var(--brand);flex:0 0 auto}
  .sec-head h2{font-size:clamp(1.65rem,2.6vw,2.3rem);line-height:1.16;letter-spacing:-.018em;color:var(--ink);font-weight:var(--hweight);text-wrap:balance}
  .sec-head p{margin-top:12px;color:var(--muted);font-size:16px;line-height:1.7;max-width:640px}
  .tech-sec{background:var(--surface)}

  /* Catalog */
  .grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:24px}
  .prod{display:flex;flex-direction:column;background:var(--paper);border:1px solid var(--line);border-radius:var(--radius);overflow:hidden;transition:border-color .18s ease,box-shadow .18s ease,transform .18s ease}
  .prod:hover{border-color:var(--line-strong);box-shadow:var(--shadow-1);transform:translateY(-2px)}
  .prod .ph{aspect-ratio:4/3;background:var(--surface);display:flex;align-items:center;justify-content:center;overflow:hidden;padding:0;height:auto}
  .prod .ph img{width:100%;height:100%;object-fit:cover;display:block}
  .prod .ph.fit-contain{background:#fff;padding:18px}
  .prod .ph.fit-contain img{object-fit:contain}
  .prod .bd{padding:20px 22px 22px;display:flex;flex-direction:column;flex:1;min-width:0}
  .prod .tag{display:block;font-size:11px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:var(--brand);background:none;border-radius:0;padding:0;margin-bottom:8px}
  .prod h3{font-size:17px;line-height:1.35;color:var(--ink);margin-bottom:0;font-weight:650;letter-spacing:-.005em}
  .prod ul{list-style:none;margin-top:12px;display:grid;gap:6px}
  .prod ul li{padding:0 0 0 15px;position:relative;font-size:13.5px;line-height:1.55;color:var(--muted)}
  .prod ul li::before{content:"";position:absolute;left:0;top:.62em;width:5px;height:5px;border-radius:50%;background:var(--line-strong)}
  .prod .more{margin-top:auto;padding-top:18px;display:inline-flex;align-items:center;gap:6px;color:var(--brand-ink);font-weight:650;font-size:14px;text-decoration:none}
  .prod .more:hover{text-decoration:underline;text-underline-offset:3px}

  /* Advantages (editorial pillars, not boxed cards) */
  .pillars{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:clamp(24px,3.5vw,44px)}
  .pillar{border-top:2px solid var(--ink);padding-top:20px;min-width:0}
  .pillar .num{display:block;font-size:12px;font-weight:700;letter-spacing:.12em;color:var(--brand);margin-bottom:12px}
  .pillar h3{font-size:18px;line-height:1.3;color:var(--ink);margin-bottom:8px;font-weight:650;letter-spacing:-.01em}
  .pillar p{font-size:14.5px;line-height:1.65;color:var(--muted)}

  /* Services / industries / process */
  .svc,.step{background:var(--paper);border:1px solid var(--line);border-radius:var(--radius);padding:24px 22px;min-width:0}
  .svc .num,.step .num{width:34px;height:34px;border-radius:8px;background:var(--brand-soft);color:var(--brand-ink);display:flex;align-items:center;justify-content:center;font-weight:700;font-size:14px;margin-bottom:14px}
  .svc h3,.step h3{font-size:17px;line-height:1.3;color:var(--ink);margin-bottom:6px;font-weight:650}
  .svc p,.step p{font-size:14px;line-height:1.65;color:var(--muted)}
  .steps{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:20px}
  .steps .step{background:transparent;border:0;border-top:2px solid var(--ink);border-radius:0;padding:18px 0 0}

  /* FAQ */
  .faq-sec{background:var(--paper);border-top:1px solid var(--line)}
  .faq{max-width:820px;margin:0}
  .faq details{border-bottom:1px solid var(--line);margin:0;background:none;border-radius:0;box-shadow:none;overflow:visible}
  .faq details:first-of-type{border-top:1px solid var(--line)}
  .faq summary{cursor:pointer;padding:20px 0;font-weight:650;font-size:16.5px;line-height:1.45;color:var(--ink);list-style:none;display:flex;justify-content:space-between;gap:24px;align-items:baseline}
  .faq summary::-webkit-details-marker{display:none}
  .faq summary::after{content:"+";font-size:22px;font-weight:400;color:var(--muted);line-height:1;flex:0 0 auto}
  .faq details[open] summary::after{content:"–"}
  .faq .ans{padding:0 0 20px;font-size:14.5px;line-height:1.7;color:var(--muted);max-width:720px}

  /* Contact */
  .contact{display:grid;grid-template-columns:minmax(0,.88fr) minmax(0,1.12fr);gap:clamp(22px,4vw,44px);align-items:start}
  .cinfo{background:var(--ink);border-radius:var(--radius);color:#fff;padding:clamp(26px,3vw,36px);position:relative;overflow:hidden}
  .cinfo::before{content:"";position:absolute;top:0;left:0;width:72px;height:3px;background:var(--accent)}
  .cinfo h3{font-size:20px;line-height:1.3;margin-bottom:12px;color:#fff}
  .cinfo p{color:rgba(255,255,255,.72);font-size:14.5px;margin-bottom:8px;overflow-wrap:anywhere}
  .cinfo .hl{color:#fff;font-weight:650}
  .cinfo a{color:#fff}
  form{background:var(--paper);border:1px solid var(--line);border-radius:var(--radius);padding:clamp(22px,3vw,32px)}
  label{display:block;font-size:13px;font-weight:650;margin:14px 0 6px;color:var(--ink)}
  label:first-of-type{margin-top:0}
  input,textarea{width:100%;padding:12px 14px;border:1px solid var(--line-strong);border-radius:8px;font-size:14.5px;font-family:inherit;background:#fff;color:var(--ink)}
  input:focus,textarea:focus{outline:none;border-color:var(--brand);box-shadow:0 0 0 3px ${rgba(primary, 0.14)}}
  .submit{margin-top:18px;width:100%;background:var(--accent);color:#fff;border:none;padding:14px;border-radius:8px;font-size:15.5px;font-weight:700;cursor:pointer}
  .submit:hover{background:var(--accent-ink)}
  .note{font-size:12px;color:var(--muted);margin-top:10px;text-align:center}

  /* Footer */
  footer{background:var(--ink);color:rgba(255,255,255,.62);padding:36px 0 32px;font-size:13.5px}
  footer .wrap p{margin:4px 0}
  footer b{color:#fff}
  footer a{color:rgba(255,255,255,.82);text-decoration:none}
  footer a:hover{text-decoration:underline}
  .trust-links{margin-top:10px}
  .trust-links a{color:rgba(255,255,255,.66)}

  /* Injected widgets (blog / founder / tools) share the token palette */
  .fv-sec{background:var(--ink);color:#fff}
  .fv-sec .sec-head .kicker{color:var(--accent)}
  .fv-sec .sec-head .kicker::before{background:var(--accent)}
  .fv-sec .sec-head h2{color:#fff}
  .fv-sec .sec-head p{color:rgba(255,255,255,.68)}

  /* Theme tweaks (active preset only) */
  ${themeTweakCss(preset)}

  /* RTL */
  [dir="rtl"] body{font-family:"Segoe UI",Tahoma,Arial,sans-serif}
  [dir="rtl"] .hero .kicker::before,[dir="rtl"] .sec-head .kicker::before{transform:scaleX(-1)}
  [dir="rtl"] .prod ul li{padding:0 15px 0 0}
  [dir="rtl"] .prod ul li::before{left:auto;right:0}
  [dir="rtl"] .stat{border-left:0;border-right:1px solid var(--line);padding:26px 24px 24px}
  [dir="rtl"] .stat:first-child{border-right:0;padding-right:0}

  /* Responsive */
  @media(max-width:1000px){
    .grid{grid-template-columns:repeat(2,minmax(0,1fr))}
    .pillars{grid-template-columns:repeat(2,minmax(0,1fr))}
    .steps{grid-template-columns:repeat(2,minmax(0,1fr))}
  }
  @media(max-width:820px){
    .contact{grid-template-columns:1fr}
    .stats .wrap{grid-template-columns:repeat(2,minmax(0,1fr))}
    .stat{border-left:0;padding:18px 18px 18px 0}
    .stat:nth-child(odd){border-right:0}
    .stat:nth-child(n+3){border-top:1px solid var(--line)}
    nav.menu{gap:14px 18px}
  }
  @media(max-width:640px){
    .grid,.pillars,.steps{grid-template-columns:1fr}
    .hero--immersive{min-height:460px}
    .hero .btns .btn{flex:1 1 auto}
    .stats .wrap{grid-template-columns:1fr 1fr}
    .stat b{font-size:1.35rem}
    .logo small{display:none}
    header.nav .wrap{padding-top:8px;padding-bottom:8px}
    nav.menu a:not(.nav-cta){display:none}
  }
  @media(prefers-reduced-motion:reduce){
    *{animation:none !important;transition:none !important;scroll-behavior:auto !important}
  }
`;
}
