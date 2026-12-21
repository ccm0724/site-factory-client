/**
 * ai_image.mjs — 首屏主视觉兜底：用 Cloudflare Workers AI 生成一张「行业氛围示意图」
 *
 * 只在官网/上传资料里找不到合格的真实横版主视觉时调用（不会覆盖真实图片）。
 * 生成结果在 manifest / intake_report / onboard_plan 里标记 `ai_generated: true` + `needs_review: true`，
 * 仅作示意背景，不代表真实工厂/团队/证书；上线前建议替换为客户实拍图。
 *
 * 配置（沿用客户仓库已有的 Secrets，无需额外申请 Key）：
 *   CLOUDFLARE_API_TOKEN   需含 Account → Workers AI → Read 权限
 *   CLOUDFLARE_ACCOUNT_ID
 *
 * 模型：@cf/leonardo/lucid-origin（支持自定义宽高，返回 base64 图片；按分辨率/步数计费，单张约 $0.02）
 */
export const AI_HERO_MODEL = "@cf/leonardo/lucid-origin";
export const AI_HERO_WIDTH = 1344;
export const AI_HERO_HEIGHT = 576;
export const AI_HERO_MAX_BYTES = 6 * 1024 * 1024;

function cleanText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

/** 构造生图提示词：只用行业/产品词营造氛围，不出现客户名、认证、数字，避免任何编造。 */
export function buildHeroPrompt({ sector = "", product = "", market = "", lang = "" } = {}) {
  const topic = [cleanText(sector), cleanText(product)].filter(Boolean).join(", ").slice(0, 160);
  const subject = topic
    ? `an abstract, aspirational visual mood inspired by ${topic}`
    : "a clean modern industrial engineering and manufacturing atmosphere";
  const langHint = lang === "vi-VN" ? "Southeast Asian modern industrial context, " : lang === "es-MX" ? "Latin American modern industrial context, " : "";
  return [
    "Wide cinematic hero banner background image for a professional B2B company website.",
    `Scene: ${subject}; ${langHint}softly lit architecture and engineering details with shallow depth of field, premium editorial style, deep blue and teal color palette.`,
    "Composition: ultra-wide landscape framing with generous empty negative space on the left side for a headline, clean and uncluttered.",
    "Strictly no people, no faces, no text, no letters, no numbers, no logos, no brand marks, no watermarks, no flags, no certificates, no product labels.",
  ].join(" ");
}

function sniffImageFormat(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8) return { format: "jpg", mime: "image/jpeg" };
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { format: "png", mime: "image/png" };
  if (buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return { format: "webp", mime: "image/webp" };
  return null;
}

/**
 * 调 Workers AI REST 生成图片。
 * 返回 { ok, skipped?, buffer?, format?, mime?, model?, requested?, status?, error? }（永远不抛异常、不回显 token）。
 */
export async function generateHeroImage({
  prompt,
  env = process.env,
  fetchImpl = globalThis.fetch,
  width = AI_HERO_WIDTH,
  height = AI_HERO_HEIGHT,
  model = AI_HERO_MODEL,
  timeoutMs = 90000,
} = {}) {
  const token = cleanText(env?.CLOUDFLARE_API_TOKEN);
  const accountId = cleanText(env?.CLOUDFLARE_ACCOUNT_ID);
  const text = cleanText(prompt);
  if (!text) return { ok: false, skipped: true, error: "空提示词" };
  if (!token || !accountId) return { ok: false, skipped: true, error: "未配置 CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID" };
  if (typeof fetchImpl !== "function") return { ok: false, skipped: true, error: "当前环境不支持 fetch" };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${model}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ prompt: text, width, height, steps: 20 }),
      signal: controller.signal,
    });
    const raw = await response.text();
    let data = null;
    try {
      data = JSON.parse(raw);
    } catch {
      return { ok: false, status: response.status, error: `生图接口返回的不是 JSON（HTTP ${response.status}）` };
    }
    if (!response.ok || data?.success === false) {
      const msg = data?.errors?.[0]?.message || cleanText(raw).slice(0, 160) || "未知错误";
      return { ok: false, status: response.status, error: `生图接口失败（HTTP ${response.status}）：${msg}` };
    }
    const b64 = cleanText(data?.result?.image || data?.image).replace(/^data:[^;]+;base64,/, "");
    if (!b64) return { ok: false, status: response.status, error: "生图接口没有返回图片数据" };
    const buffer = Buffer.from(b64, "base64");
    if (buffer.length < 16 * 1024) return { ok: false, status: response.status, error: `生成的图片太小（${buffer.length}B）` };
    if (buffer.length > AI_HERO_MAX_BYTES) return { ok: false, status: response.status, error: `生成的图片太大（${Math.round(buffer.length / 1024 / 1024)}MB）` };
    const kind = sniffImageFormat(buffer);
    if (!kind) return { ok: false, status: response.status, error: "生图接口返回的图片格式无法识别（不是 JPG/PNG/WebP）" };
    return { ok: true, buffer, format: kind.format, mime: kind.mime, model, requested: { width, height }, bytes: buffer.length };
  } catch (error) {
    const msg = error?.name === "AbortError" ? `生图超时（${Math.round(timeoutMs / 1000)} 秒）` : String(error?.message || error);
    return { ok: false, error: `生图请求失败：${msg.slice(0, 160)}` };
  } finally {
    clearTimeout(timer);
  }
}
