/**
 * site_design.mjs — 站点设计系统（设计令牌 + 主题预设 + 页面 CSS）
 *
 * 设计规则（参考 AstroWind / Play Tailwind 等 MIT 开源模板的通用做法，自研实现）：
 *   1. 设计令牌集中：颜色 / 字体 / 圆角 / 间距 / 容器宽度全部走 CSS 变量，模板只引用变量。
 *   2. 主题预设：同一套语义组件，通过 hero 版式与令牌差异形成视觉家族（industrial / editorial / atlas），
 *      避免所有站点长得一模一样（站群 footprint），同时保证每一套都过同一份版式质量规则。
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
  },
  editorial: {
    id: "editorial",
    label: "编辑分栏（左文右图主视觉 + 浅色底）",
    hero: "split",
    radius: "8px",
    headingWeight: 700,
    kickerStyle: "rule",
  },
  atlas: {
    id: "atlas",
    label: "硬朗图册（全幅主视觉 + 小圆角 + 粗标题）",
    hero: "immersive",
    radius: "3px",
    headingWeight: 800,
    kickerStyle: "rule",
  },
};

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
  return {
    theme: preset.id,
    primary,
    accent,
    brandInk: mixHex(primary, "#06131b", 0.45),
    brandSoft: mixHex(primary, "#ffffff", 0.86),
    accentInk: mixHex(accent, "#06131b", 0.35),
    radius: preset.radius,
    headingWeight: preset.headingWeight,
  };
}

export function renderSiteCss({ primary = "#127bbf", accent = "#12b287", theme = "industrial" } = {}) {
  const t = themeTokens({ primary, accent, theme });
  const preset = resolveTheme(theme);
  const splitHeroCss = preset.hero === "split" ? `
  .hero--split{background:var(--surface);color:var(--ink);padding:clamp(38px,5.5vw,72px) 0;border-bottom:1px solid var(--line)}
  .hero--split .hero-grid{display:grid;grid-template-columns:minmax(0,1.02fr) minmax(0,.98fr);gap:clamp(28px,4.5vw,60px);align-items:center}
  .hero--split .hero-bg{position:static;width:100%;height:100%;min-height:380px;max-height:560px;object-fit:cover;border-radius:var(--radius);display:block}
  .hero--split::before{display:none}
  .hero--split .kicker{color:var(--brand);border:0;background:none;padding:0;letter-spacing:.14em;border-radius:0}
  .hero--split .kicker::before{background:var(--brand)}
  .hero--split h1{color:var(--ink)}
  .hero--split p{color:var(--muted)}
  .hero--split .btn-ghost{border-color:var(--line-strong);color:var(--ink)}
  .hero--split .btn-ghost:hover{border-color:var(--ink)}
  @media(max-width:900px){.hero--split .hero-grid{grid-template-columns:1fr}.hero--split .hero-bg{min-height:260px;max-height:380px;order:-1}}
` : "";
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
    --shadow-1:0 1px 2px rgba(12,26,34,.04),0 10px 30px -18px rgba(12,26,34,.22);
  }
  *{margin:0;padding:0;box-sizing:border-box}
  html{scroll-behavior:smooth;-webkit-text-size-adjust:100%}
  body{font-family:var(--font);background:var(--paper);color:var(--ink);line-height:1.65;font-size:16px;font-synthesis-weight:none}
  img{max-width:100%}
  a{color:var(--brand-ink)}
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
  ${splitHeroCss}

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
