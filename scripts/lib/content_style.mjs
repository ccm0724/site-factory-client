/**
 * content_style.mjs — 反模板/反 AI 腔的确定性风格层 + 文章体裁（format）选择 + 跨篇查重 + 事实使用统计
 *
 * 设计原则（不把规则定死）：
 *   - 风格检查只产出「提醒 + 分数」，不拦截发布；由写稿脚本把它当作润色建议回传给模型再改一轮。
 *     真正硬拦截只留给：事实编造（数字/认证不在事实库）、格式破坏、与已有文章近似到查重阈值。
 *   - 体裁、字数、是否需要表格/列表/FAQ 都是「建议 + 按需」，不再要求每篇长成同一个骨架。
 *
 * 纯函数，零 IO / 零网络。
 *
 * 反模板规则参考并独立实现自以下 MIT 开源项目的模式清单（只借鉴模式，不引入运行时依赖）：
 *   - blader/humanizer（26 patterns, MIT）
 *   - Aboudjem/humanizer-skill（55 patterns, MIT）
 *   - hardikpandya/stop-slop（phrases/structures, MIT）
 *   - tbhb/vale-ai-tells（AI tells glossary, MIT）
 */
import { wordCount as langWordCount } from "./languages.mjs";

/* ------------------------------------------------------------------ */
/* 文章体裁（选型指南 / 对比 / 故障排查 / 案例 / 原理问答）              */
/* ------------------------------------------------------------------ */

export const ARTICLE_FORMATS = [
  {
    id: "guide",
    label: "选型/操作指南",
    signals: /(how to|how do|choose|choosing|select|selection|guide|gu[ií]a|c[oó]mo elegir|c[oó]mo seleccionar|c[oó]mo escoger|elegir|escoger|qu[ée] pedir|checklist|chọn|cách chọn|lựa chọn|hướng dẫn|comment choisir|choisir|auswahl|ratgeber|como escolher|guia|come scegliere|guida|как выбрать|руководство|كيفية|اختيار|nasıl seçilir|rehber|cara memilih|panduan|วิธีเลือก|เลือกอย่างไร|選び方|選定|선택|가이드)/i,
    wordRange: [750, 1400],
    tone: "按实际决策顺序或关键参数展开，帮读者做选择；不要写成面面俱到的教科书",
    blocks: "表格、清单只在确实帮助比较时出现（都不是必须）；FAQ 可选（2–4 个买家真会问的问题）；结尾给一个实用判断，不必写总结段",
  },
  {
    id: "comparison",
    label: "方案/成本对比",
    signals: /(\bvs\.?\b|versus|compar|comparativa|compare|对比|比较|so sánh|so sanh|contra\b|vergleich|confronto|сравн|مقارنة|karşılaştır|bandingkan|เปรียบเทียบ|比較|비교)/i,
    wordRange: [700, 1350],
    tone: "围绕两种材料/两种做法/两条运维路线的取舍来写，讲清各自适用的边界条件，不要两边都写成广告",
    blocks: "可以放一个对比表，但只用事实库里有的参数；FAQ 可选；结尾可以给一个简单的选择规则，不必强行总结或推销",
  },
  {
    id: "troubleshooting",
    label: "故障排查/运维",
    signals: /(troubleshoot|problem|problema|falla|aver[ií]a|故障|排查|异常|维护|maint|cleaning|limpieza|vệ sinh|sự cố|xử lý|khắc phục|panne|entretien|wartung|störung|manutenção|problemi|ошибк|неисправ|صيانة|مشكل|bakım|sorun|perawatan|masalah|บำรุง|ปัญหา|メンテナンス|유지|문제)/i,
    wordRange: [650, 1300],
    tone: "按「现象 → 常见原因 → 怎么判断/怎么处理」来写，用条件句区分不同情形，像现场工程师在讲经验",
    blocks: "步骤可以写成短列表或短语式小标题（全篇统一即可）；不要为凑结构加表格；FAQ 可选（1–3 个现场常问）；结尾落到一个具体可执行的检查项，不要喊口号",
  },
  {
    id: "case",
    label: "场景/应用案例",
    signals: /(case study|caso|案例|project|proyecto|dự án|ứng dụng|应用|场景|scenario|escenario|exemple|beispiel|fallstudie|anwendungs|projeto|应用案例|casi|пример|حالة|دراسة|örnek|vaka|studi kasus|กรณีศึกษา|事例|導入|사례|적용)/i,
    wordRange: [700, 1350],
    tone: "围绕一个具体工况/一类客户遇到的问题展开，写清楚条件、约束和取舍；没有真实案例时不要编客户名、项目名或评价，用「典型工况」表述",
    blocks: "可以用一小段条件说明加几组要点；表格可选；FAQ 可选；不要虚构客户评价或业绩",
  },
  {
    id: "explainer",
    label: "原理/问答科普",
    signals: /(what is|why|qué es|por qué|cómo funciona|tại sao|vì sao|là gì|nguyên lý|原理|是什么|为什么|comment|pourquoi|was ist|warum|o que é|por que|cos'è|perché|что такое|почему|ما هو|لماذا|nedir|neden|apa itu|mengapa|คืออะไร|ทำไม|とは|なぜ|이란|왜)/i,
    wordRange: [600, 1200],
    tone: "用清楚、口语化的解释回答一个具体问题；可以承认边界和例外，不用面面俱到",
    blocks: "短段落即可，不强制表格/列表；FAQ 可选（1–3 个延伸问题）；结尾不要写「Conclusión/In summary」式总结，最后一段给一个实用提醒即可",
  },
];

/** 稳定哈希（字符串 → 0..1），用于没有明显体裁信号时的确定性轮换。 */
function stableUnit(str) {
  let h = 2166136261;
  for (let i = 0; i < String(str).length; i += 1) {
    h ^= String(str).charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10000) / 10000;
}

/**
 * 给当前选题挑一个体裁：
 *   1) 先看标题/关键词/簇里有没有体裁信号；
 *   2) 最近几篇用过的体裁会被扣分（避免连续同一个骨架）；
 *   3) 仍然并列时按 seed 稳定轮换（同一个选题重跑结果一致）。
 */
export function pickArticleFormat({ title = "", keyword = "", intent = "", recentFormats = [], seed = "" } = {}) {
  const text = `${title || ""} ${keyword || ""}`;
  const recent = (recentFormats || []).filter(Boolean).slice(0, 4);
  const scored = ARTICLE_FORMATS.map((fmt) => {
    let score = 0;
    if (fmt.signals.test(text)) score += 6;
    if (String(intent || "").toLowerCase() === "commercial" && (fmt.id === "comparison" || fmt.id === "guide")) score += 1;
    if (String(intent || "").toLowerCase() === "informational" && (fmt.id === "explainer" || fmt.id === "troubleshooting")) score += 0.5;
    // 最近 1 篇同体裁 -3；最近 3 篇内出现过再 -2；更早 -1
    const idx = recent.indexOf(fmt.id);
    if (idx === 0) score -= 3;
    else if (idx >= 0 && idx < 3) score -= 2;
    else if (idx >= 0) score -= 1;
    // 只有信号明确命中（>=6）时才压过轮换扣分，保证连续不重样
    score += stableUnit(`${seed}|${fmt.id}`) * 0.9;
    return { fmt, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return { ...scored[0].fmt };
}

/** 字/词数（跟随语言注册表；中文/日文/泰文等按字符折算）。 */
function countWords(text, lang) {
  return langWordCount(text, lang);
}

/* ------------------------------------------------------------------ */
/* 分语种 AI 套话 / 模板句式黑名单（命中只提醒、不拦截）                 */
/* ------------------------------------------------------------------ */

const CLICHE_PATTERNS = [
  // 通用 / 英文
  /\bin today'?s\b/i,
  /\bin the (?:ever[- ]evolving|rapidly (?:evolving|changing)|modern|digital) (?:world|landscape|era|age)\b/i,
  /\b(?:delve|dive) (?:into|deep into)\b/i,
  /\bunlock(?:ing)? (?:the )?(?:potential|power|secret|value|benefits)\b/i,
  /\b(game[- ]chang(?:er|ing)|cutting[- ]edge|state[- ]of[- ]the[- ]art|seamless(?:ly)?|revolutioniz\w*|next[- ]level|tapestry|testament to|look no further|elevate your|empower(?:ing)? your|navigate the (?:complex|landscape)|at the end of the day|it'?s important to note|it is worth noting|needless to say)\b/i,
  /\bnot (?:just|only) [^.!?\n]{2,60} but\b/i,
  /\bmore than just\b/i,
  /\b(?:in conclusion|to sum up|to summarize|in summary|all in all)\b/i,
  // 西班牙语
  /\ben (?:el|este) (?:mundo|mercado|panorama) (?:actual|digital|global|de hoy)\b/i,
  /\ben (?:la|esta) (?:era|época) (?:digital|actual)?\b/i,
  /\ben (?:constante|permanente) (?:evolución|cambio|transformación)\b/i,
  /\b(?:cabe (?:destacar|señalar|mencionar)|es (?:importante|fundamental|clave|esencial) (?:destacar|señalar|mencionar|tener en cuenta)|vale la pena (?:destacar|mencionar)|sin lugar a dudas|en definitiva|en resumen|en conclusión|para concluir|para finalizar|en pocas palabras)\b/i,
  /\bno (?:se trata )?solo (?:de )?[^.!?\n]{2,70} sino\b/i,
  /\bno es solo [^.!?\n]{2,60} sino\b/i,
  /\b(?:sumérgete|adéntrate|descubre (?:cómo|el poder)|desbloquea|revolucion\w*|llevar? (?:tu|su) .{0,30} al siguiente nivel|un abanico de|juega un papel (?:crucial|fundamental|clave|importante)|sin más preámbulos)\b/i,
  /\b(?:por qué elegirnos|no busques más)\b/i,
  // 越南语
  /\btrong (?:thời đại|kỷ nguyên|bối cảnh)\b/i,
  /\bkhông (?:chỉ|phải chỉ) (?:là )?[^.!?\n]{2,60} mà còn\b/i,
  /\b(?:đóng vai trò (?:quan trọng|then chốt|thiết yếu)|không thể phủ nhận|không thể bỏ qua|tóm lại|hãy cùng (?:khám phá|tìm hiểu)|khám phá ngay|nâng tầm|giải pháp toàn diện|chìa khóa (?:thành công|cho)|bước đệm vững chắc)\b/i,
  // 葡语
  /\bno (?:mundo|mercado|cenário) (?:atual|moderno)\b/i,
  /\b(?:nos dias de hoje|na era digital|em constante evolução|é importante (?:destacar|ressaltar)|vale ressaltar|em resumo|em conclusão|para resumir|não é apenas|não se trata apenas|mais do que (?:um|uma)|mergulhe|desbloqueie|revolucion\w*|levar ao próximo nível|papel (?:crucial|fundamental))\b/i,
  // 法语
  /\bdans (?:le monde|un monde) (?:actuel|de plus en plus)\b/i,
  /\b(?:à l'ère (?:du numérique|de)|il est important de (?:noter|souligner)|il convient de (?:noter|souligner)|en conclusion|en résumé|pour conclure|en somme|non seulement [^.!?\n]{2,60} mais (?:aussi|encore)|plus qu'un (?:simple)?|plongez dans|débloquez|révolutionn\w*|joue un rôle (?:crucial|clé|essentiel))\b/i,
  // 德语
  /\b(?:in der heutigen (?:Welt|Zeit)|es ist wichtig zu (?:betonen|erwähnen)|zusammenfassend|abschließend lässt sich sagen|nicht nur [^.!?\n]{2,60} sondern auch|mehr als nur|tauchen Sie ein|entdecken Sie die (?:Macht|Welt)|revolutionär|spielt eine (?:wichtige|entscheidende) Rolle|bahnbrechend)\b/i,
  // 俄语 / 阿语 / 土语 / 印尼语 / 泰语 / 日语 / 韩语
  /\b(?:в современном мире|стоит отметить|таким образом|в заключение|не только [^.!?\n]{2,50} но и)\b/i,
  /(?:في عالم اليوم|من الجدير بالذكر|تجدر الإشارة|في الختام|ليس فقط[^.!?\n]{2,40}بل)/,
  /\b(?:günümüzde|günümüz dünyasında|sadece[^.!?\n]{2,40}değil|unutmamak gerekir|sonuç olarak|özetle)\b/i,
  /\b(?:di era (?:digital|modern)|dalam dunia (?:saat ini|modern)|tidak hanya[^.!?\n]{2,40}tetapi|perlu diingat|sebagai kesimpulan|singkatnya)\b/i,
  /(?:ในโลกปัจจุบัน|ไม่เพียงแต่|กล่าวโดยสรุป|สรุปได้ว่า)/,
  /(?:現代の|だけでなく|言うまでもなく|まとめると|結論として)/,
  /(?:오늘날|현대 사회|뿐만 아니라|결론적으로|요약하자면)/,
  // —— 以下补充自 humanizer / humanizer-skill / stop-slop / vale-ai-tells 的高频 AI tells ——
  /\b(?:it'?s|it is) worth noting\b/i,
  /\b(?:stands?|serves?) as a (?:testament|reminder|cornerstone|pillar)\b/i,
  /\b(?:plays?|playing) a (?:vital|crucial|key|pivotal|significant) role\b/i,
  /\bunderscor(?:e|es|ing) (?:the )?(?:importance|need|value|significance)\b/i,
  /\b(?:foster|fosters|fostering|fostered) (?:innovation|growth|collaboration|creativity|trust)\b/i,
  /\bin the (?:realm|landscape|sphere|world) of\b/i,
  /\b(?:unlock|elevate|empower|supercharge|revolutioni[sz]e) (?:your|the|its|new|a|an)\b/i,
  /\b(?:a|an|the) (?:game[- ]changer|testament to|tapestry of|beacon of)\b/i,
  /\b(?:seamlessly|effortlessly) (?:integrat\w+|connect\w+|blend\w+|flow\w+)\b/i,
  /\bwhen it comes to\b/i,
  /\bat (?:its core|the end of the day)\b/i,
  /\bthe (?:future|road) (?:looks|is|ahead) (?:bright|promising|exciting)\b/i,
  /\b(?:exciting|thrilling) times (?:lie|are) ahead\b/i,
  /\bpoised for (?:growth|success|expansion)\b/i,
  /\b(?:en|a) (?:la|el) (?:actualidad|mundo actual|panorama actual|era digital|época actual)\b/i,
  /\b(?:resulta|es) (?:imprescindible|fundamental|clave|crucial|vital) (?:destacar|señalar|mencionar|tener en cuenta|contar con)\b/i,
  /\b(?:cabe mencionar|vale la pena mencionar|no cabe duda|sin lugar a dudas|marca un antes y un después|de la mano de|en el ámbito de|en materia de|un sinfín de)\b/i,
  /\b(?:desempeña|juega) un papel (?:vital|clave|fundamental|esencial)\b/i,
  /\b(?:en|hoy en) día\b/i,
  /(?:trong bối cảnh hiện nay|xét cho cùng|suy cho cùng|đáng chú ý là|cần lưu ý rằng|không thể phủ nhận rằng|vượt trội hơn hẳn|một cách toàn diện|chìa khóa vàng|bước tiến vượt bậc|mang đến giải pháp)/i,
  /(?:no mundo atual|nos dias de hoje|vale ressaltar|é importante destacar|desempenha um papel (?:crucial|fundamental|importante)|não se trata apenas|mais do que um)\b/i,
  /\b(?:dans le monde actuel|à l'ère du numérique|il est important de (?:noter|souligner)|il convient de (?:noter|souligner)|joue un rôle (?:crucial|clé|essentiel)|plus qu'un simple)\b/i,
  /\b(?:in der heutigen (?:Welt|Zeit)|es ist wichtig zu (?:betonen|erwähnen)|spielt eine (?:wichtige|entscheidende|zentrale) Rolle|mehr als nur ein|nicht nur [^.!?\n]{2,50} sondern auch)\b/i,
];

const TRANSITION_STARTERS = [
  "además", "asimismo", "por otro lado", "por otra parte", "sin embargo", "no obstante",
  "furthermore", "moreover", "however", "additionally", "also", "besides",
  "ngoài ra", "hơn nữa", "bên cạnh đó", "tuy nhiên", "mặt khác",
  "oltre", "inoltre", "tuttavia", "além disso", "por outro lado", "contudo",
  "de plus", "en outre", "cependant", "par ailleurs", "darüber hinaus", "außerdem", "jedoch",
  "кроме того", "однако", "بالإضافة إلى ذلك", "ومع ذلك", "ayrıca", "ancak",
  "selain itu", "namun", "นอกจากนี้", "อย่างไรก็ตาม", "また", "さらに", "しかし", "또한", "그러나",
].filter(Boolean);

const CONCLUSION_HEADING_RE = /^(?:\d+[.)]\s*)?(?:conclusi[oó]n|conclusion|conclusão|resumen|resumo|summary|in summary|to sum up|en resumen|en conclusión|para concluir|tóm lại|kết luận|tổng kết|fazit|zusammenfassung|en résumé|pour conclure|заключение|итоги|الخاتمة|خلاصة|sonuç|özet|kesimpulan|ringkasan|บทสรุป|สรุป|まとめ|結論|결론|요약)\b/i;

const CTA_ENDING_RE = /(cont[aá]ct(?:e|en|ar|o|anos)?|liên hệ|hãy liên hệ|solicit(?:e|ar)|env[ií](?:e|en)|reach out|get in touch|whatsapp|hablemos|hablamos|escr[ií]banos|escreva|fale conosco)/i;

const ANTI_PATTERN_RE = /\b(?:not only|not just|no solo|no es solo|no se trata solo|non solo|nicht nur|non seulement|não é apenas|não se trata apenas|không chỉ|не только)\b[^.!?\n]{2,70}\b(?:but|sino|ma anche|sondern|mais|mà còn|но и)\b/i;

// 助手/客服口吻残留（漏进正文就是明显事故，属于高优先级提醒）
const ASSISTANT_ARTIFACT_PATTERNS = [
  /\b(?:i hope (?:this|that)|hope this) helps\b/i,
  /\b(?:great|excellent) question\b/i,
  /\byou'?re absolutely right\b/i,
  /\bwould you like me to\b/i,
  /\blet me know if (?:you|there'?s|you'?d)\b/i,
  /\bas an ai(?: language model)?\b/i,
  /\bi'?m happy to help\b/i,
  /\bhere is (?:a|the) (?:summary|draft|article)\b/i,
  /(?:espero que (?:esta|esta información|esto|te sea|le sea)[^.!?\n]{0,45}(?:útil|sirva|ayude)|¡?excelente pregunta|por supuesto!|¿quieres que te (?:ayude|escriba)|¿deseas que (?:te ayude|agregue)|déjame saber si|hágamelo saber si|como (?:una )?(?:IA|inteligencia artificial))/i,
  /(?:hy vọng (?:thông tin|nội dung|bài viết) này (?:hữu ích|giúp ích)|câu hỏi tuyệt vời|tất nhiên!|bạn có muốn tôi|hãy cho tôi biết nếu|với tư cách là (?:một )?(?:AI|trí tuệ nhân tạo))/i,
  /(?:espero que (?:isso|isto) (?:ajude|seja útil)|excelente pergunta|claro!|gostaria que eu|avise-me se|como (?:uma )?IA)/i,
  /(?:j'?espère que cela (?:vous )?aide|excellente question|bien sûr !|voulez-vous que je|n'?hésitez pas à me|en tant qu'?(?:IA|intelligence artificielle))/i,
  /(?:ich hoffe,? (?:das|dies) hilft|gute frage|natürlich!|möchten sie,? dass ich|als (?:KI|künstliche intelligenz))/i,
];

// 知识截止/免责声明残留
const CUTOFF_DISCLAIMER_PATTERNS = [
  /\bas of my last (?:knowledge )?(?:update|training)\b/i,
  /\bup to my (?:last )?(?:knowledge|training) (?:update|cutoff)\b/i,
  /\bwhile specific details are limited\b/i,
  /\bbased on (?:the )?available information\b/i,
  /(?:hasta mi última (?:actualización|entrenamiento)|según la información disponible|hasta donde tengo conocimiento)/i,
  /(?:tính đến lần cập nhật (?:kiến thức )?gần nhất|dựa trên thông tin (?:hiện có|có sẵn))/i,
];

// 空泛的乐观收尾
const POSITIVE_CONCLUSION_PATTERNS = [
  /\bthe future looks (?:bright|promising)\b/i,
  /\b(?:exciting|better) times (?:lie|are) ahead\b/i,
  /\ba step in the right direction\b/i,
  /\b(?:bright|promising) future (?:ahead|awaits)\b/i,
  /(?:el futuro (?:es|se ve|luce) (?:prometedor|brillante)|tiempos (?:emocionantes|mejores) (?:por venir|se avecinan)|un paso en la dirección correcta)/i,
  /(?:tương lai (?:tươi sáng|rộng mở|đang chờ đón)|một bước đi đúng đắn|thời kỳ đầy hứa hẹn)/i,
];

// 模糊限定 / 填充词（少量正常，成串出现才提醒）
const FILLER_HEDGE_PATTERNS = [
  /\b(?:could potentially|might possibly|it (?:could|might) be argued|to some extent|to a certain (?:degree|extent)|in some ways|generally speaking|as a general rule|one might say|there is a sense that)\b/i,
  /\b(?:in order to|due to the fact that|at this point in time|for the purpose of|in the event that|with regard to|in terms of)\b/i,
  /\b(?:en cierto modo|hasta cierto punto|en cierta medida|podría decirse|se podría argumentar|en términos generales|por lo general|de alguna manera)\b/i,
  /\b(?:ở một mức độ nào đó|theo một cách nào đó|nói chung là|có thể nói rằng|dường như là|trong trường hợp mà)\b/i,
];

// 段落开头的「预告式/开场白」句子
const THROAT_CLEARING_RE = /^(?:here'?s (?:what|why|how|the)|it turns out|the truth is|let me be clear|let'?s (?:dive|delve|explore|take a look)|(?:in|this) (?:article|guide|post) (?:will|covers|explains|explores?|we)|when it comes to|at its core|at the end of the day|the (?:good|bad) news is|the catch is|the key takeaway|needless to say|it (?:is|'?s) worth noting|in today'?s|en este (?:artículo|guía|post)|a continuación|vamos a (?:ver|analizar|explorar)|cabe (?:mencionar|destacar|señalar)|es importante (?:señalar|destacar|mencionar)|la verdad es que|lo cierto es que|el problema es que|la clave está en|descubre cómo|antes de empezar|trong bài viết này|dưới đây là|chúng ta (?:sẽ cùng )?(?:tìm hiểu|khám phá|xem xét)|cần nói thêm rằng|sự thật là|vấn đề là|điều quan trọng là|hãy cùng (?:tìm hiểu|khám phá)|neste artigo|a seguir|vamos (?:ver|analisar|explorar)|dans cet article|nous allons (?:voir|examiner)|in diesem artikel|im folgenden|zunächst einmal)/i;

/** 统计一组正则在文本中的总命中次数与去重样例。 */
function countPatternHits(text, patterns) {
  const hits = [];
  let count = 0;
  for (const re of patterns) {
    const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
    const rx = new RegExp(re.source, flags);
    let m;
    while ((m = rx.exec(text)) !== null) {
      const value = String(m[0] || "").replace(/\s+/g, " ").trim();
      if (value) {
        hits.push(value);
        count += 1;
      }
      if (m.index === rx.lastIndex) rx.lastIndex += 1;
    }
  }
  const samples = [...new Set(hits.map((h) => h.toLowerCase()))];
  return { count, samples: samples.slice(0, 4) };
}

/* ------------------------------------------------------------------ */
/* 风格分析（只提醒，不拦截）                                            */
/* ------------------------------------------------------------------ */

function stripForStyle(body) {
  return String(body || "")
    .replace(/\r\n/g, "\n")
    .replace(/^\s*```[\s\S]*?```\s*$/gm, " ")
    .replace(/^#{1,6}\s+.*$/gm, "")
    .replace(/^\s*\|.*\|\s*$/gm, "")
    .replace(/^\s*>\s?/gm, "");
}

function plainSentences(text) {
  return String(text || "")
    .replace(/\n+/g, " ")
    .split(/(?<=[.!?。！？…])\s+|(?<=[.!?。！？…])(?=[A-ZÁÉÍÓÚÀÂÊÔĂĐƯƠ])/)
    .map((s) => s.trim())
    .filter((s) => s.length > 1);
}

function firstTokenPair(paragraph) {
  const tokens = String(paragraph || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  return tokens.length >= 2 ? tokens.slice(0, 2).join(" ") : (tokens[0] || "");
}

/**
 * 确定性风格体检：识别常见的「AI/模板腔」信号，给出 0–100 的分数与提醒清单。
 * 面向所有语种，但只对明显模式报警；文本干净时不会产生 warning。
 */
export function analyzeStyle(body, { lang = "", keyword = "" } = {}) {
  const raw = String(body || "");
  const text = stripForStyle(raw);
  const lower = raw.toLowerCase();
  const warnings = [];
  let score = 100;
  const deduct = (points) => { score = Math.max(0, score - points); };
  const push = (code, severity, detail, count) => {
    warnings.push({ code, severity, detail, ...(count != null ? { count } : {}) });
  };

  // 1) 套话黑名单
  const clicheHits = [];
  for (const re of CLICHE_PATTERNS) {
    const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
    const rx = new RegExp(re.source, flags);
    const m = rx.exec(raw);
    if (m) clicheHits.push(m[0].replace(/\s+/g, " ").trim());
  }
  const clicheDistinct = [...new Set(clicheHits.map((s) => s.toLowerCase()))];
  if (clicheDistinct.length) {
    const severe = clicheDistinct.length >= 4;
    push("cliche_phrases", severe ? "high" : "medium",
      `出现 ${clicheDistinct.length} 处 AI 套话/模板句式：${clicheDistinct.slice(0, 5).map((s) => `「${s}」`).join("、")}；改成具体、平实的说法或删掉`,
      clicheDistinct.length);
    deduct(Math.min(30, clicheDistinct.length * 6));
  }

  // 1b) 助手口吻残留 / 知识截止声明 / 隐藏字符：都是明显的生成事故，只提醒但优先级高
  const assistant = countPatternHits(raw, ASSISTANT_ARTIFACT_PATTERNS);
  if (assistant.count) {
    push("assistant_artifacts", "high", `出现助手/客服口吻残留（${assistant.samples.join("、")}）；正文不能保留对话腔、客服式结尾或「作为AI」之类表述`, assistant.count);
    deduct(Math.min(20, assistant.count * 10));
  }
  const cutoff = countPatternHits(raw, CUTOFF_DISCLAIMER_PATTERNS);
  if (cutoff.count) {
    push("knowledge_cutoff_disclaimer", "high", `出现知识截止/免责声明残留（${cutoff.samples.join("、")}）；直接陈述事实或删掉`, cutoff.count);
    deduct(Math.min(15, cutoff.count * 10));
  }
  const invisible = raw.match(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g) || [];
  if (invisible.length) {
    push("hidden_characters", "high", `含 ${invisible.length} 个零宽/不可见字符（复制残留或规避检测痕迹），必须删掉`, invisible.length);
    deduct(Math.min(15, invisible.length * 4));
  }

  // 2) 段落节奏：段落长度、每段开头
  const paragraphs = text
    .split(/\n{2,}/)
    .map((p) => p.replace(/^\s*[-*]\s+/gm, "").trim())
    .filter((p) => p && !/^\|/.test(p) && !/^#{1,6}\s/.test(p));
  const paraWords = paragraphs.map((p) => Math.max(1, countWords(p, lang)));
  if (paragraphs.length >= 5) {
    const mean = paraWords.reduce((a, b) => a + b, 0) / paraWords.length;
    const variance = paraWords.reduce((a, b) => a + (b - mean) ** 2, 0) / paraWords.length;
    const cv = mean > 0 ? Math.sqrt(variance) / mean : 0;
    if (cv < 0.28) {
      push("uniform_paragraphs", "medium", `各段长度太平均（变异系数 ${cv.toFixed(2)}），读起来像模板；把长短段交错，别每段都差不多长`, paragraphs.length);
      deduct(8);
    }
  }
  if (paragraphs.length >= 4) {
    // 每段开头是不是「短断言 + 展开」
    let shortOpeners = 0;
    for (const p of paragraphs) {
      const first = plainSentences(p)[0] || p;
      const w = countWords(first, lang);
      if (w <= 4 || first.length <= 14) shortOpeners += 1;
    }
    const ratio = shortOpeners / paragraphs.length;
    if (ratio >= 0.55 && shortOpeners >= 3) {
      push("short_assertion_openers", "medium", `${shortOpeners}/${paragraphs.length} 段用短断言开头再接解释（典型 AI 节奏）；有的段落可以直接把话说完整`, shortOpeners);
      deduct(10);
    }
    // 段落开头重复
    const openerCounts = new Map();
    for (const p of paragraphs) {
      const key = firstTokenPair(p);
      if (key) openerCounts.set(key, (openerCounts.get(key) || 0) + 1);
    }
    const topOpener = [...openerCounts.entries()].sort((a, b) => b[1] - a[1])[0];
    if (topOpener && topOpener[1] >= 3 && topOpener[1] / paragraphs.length >= 0.28) {
      push("repeated_openers", "minor", `有 ${topOpener[1]} 段都以「${topOpener[0]}」开头，读着像同一句式；换几种开头方式`, topOpener[1]);
      deduct(8);
    }
  }

  // 3) 句式花样：破折号、排比/对仗、连接词开头占比
  const words = Math.max(1, countWords(text, lang));
  const emDashes = (raw.match(/[—]| – /g) || []).length;
  if (emDashes >= 4 && (emDashes / words) * 100 > 1.4) {
    push("em_dash_overuse", "minor", `破折号用了 ${emDashes} 次（每百词 ${((emDashes / words) * 100).toFixed(1)}），少用更像人写`, emDashes);
    deduct(5);
  }
  const antiPatterns = (plainSentences(text).join(" ").match(new RegExp(ANTI_PATTERN_RE.source, "gi")) || []).length;
  if (antiPatterns >= 2) {
    push("formulaic_antithesis", "minor", `「不是…而是…」式对仗出现 ${antiPatterns} 次，删掉一部分或换直白表达`, antiPatterns);
    deduct(6);
  }
  const sentences = plainSentences(text);
  if (sentences.length >= 6) {
    let transitionStarts = 0;
    for (const s of sentences) {
      const head = String(s).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").slice(0, 28);
      if (TRANSITION_STARTERS.some((t) => head.startsWith(t))) transitionStarts += 1;
    }
    if (transitionStarts >= 4 && transitionStarts / sentences.length > 0.3) {
      push("transition_overuse", "minor", `${transitionStarts}/${sentences.length} 个句子用连接词开头，显得机械；靠内容衔接即可`, transitionStarts);
      deduct(6);
    }
  }

  // 3b) 句子节奏（burstiness）：句长变化太小，读起来像节拍器
  const sentenceLens = sentences.map((s) => countWords(s, lang)).filter((n) => n > 0);
  if (sentenceLens.length >= 8) {
    const mean = sentenceLens.reduce((a, b) => a + b, 0) / sentenceLens.length;
    const variance = sentenceLens.reduce((a, b) => a + (b - mean) ** 2, 0) / sentenceLens.length;
    const cv = mean > 0 ? Math.sqrt(variance) / mean : 0;
    if (mean >= 8 && cv < 0.32) {
      push("uniform_sentences", "medium", `句子长度太整齐（平均 ${mean.toFixed(1)} 词，变异系数 ${cv.toFixed(2)}）；插两句很短的和一句带条件的，节奏才自然`, sentenceLens.length);
      deduct(8);
    }
  }

  // 3c) 段落开头的开场白 / 预告句
  let throatCount = 0;
  const throatSamples = [];
  for (const p of paragraphs) {
    const first = (plainSentences(p)[0] || p).trim();
    if (THROAT_CLEARING_RE.test(first)) {
      throatCount += 1;
      if (throatSamples.length < 2) throatSamples.push(first.slice(0, 32));
    }
  }
  if (throatCount >= 2 || (throatCount === 1 && paragraphs.length >= 4 && paragraphs.length <= 8)) {
    push("throat_clearing_openers", "minor", `有 ${throatCount} 段用开场白/预告句起头（${throatSamples.join("、")}）；直接说正事`, throatCount);
    deduct(throatCount >= 2 ? 6 : 3);
  }

  // 3d) 模糊限定 / 填充短语成串出现
  const hedges = countPatternHits(raw, FILLER_HEDGE_PATTERNS);
  if (hedges.count >= 3) {
    push("hedging_fillers", "minor", `模糊限定/填充短语出现 ${hedges.count} 次（${hedges.samples.join("、")}）；删掉多余的「可能/某种程度上/一般来说」，把话说实`, hedges.count);
    deduct(Math.min(8, hedges.count * 2));
  }

  // 3e) 大段加粗 / 清单化：重点标记堆砌会让文章像提纲
  const boldSpans = raw.match(/\*\*[^*\n]{1,80}\*\*/g) || [];
  if (boldSpans.length >= 8 && (boldSpans.length / words) * 100 > 2.5) {
    push("bold_overuse", "minor", `加粗用了 ${boldSpans.length} 处，像重点标记堆砌；只留 2–3 处真正关键的`, boldSpans.length);
    deduct(4);
  }
  const rawLines = raw.split("\n").filter((l) => l.trim());
  const bulletLines = rawLines.filter((l) => /^\s*(?:[-*+]|\d+[.)])\s+/.test(l));
  if (bulletLines.length >= 12 && bulletLines.length / Math.max(1, rawLines.length) > 0.5) {
    push("list_overuse", "minor", `列表行占比 ${(bulletLines.length / rawLines.length * 100).toFixed(0)}%（${bulletLines.length}/${rawLines.length}），正文快成提纲了；能连成句的改回自然段`, bulletLines.length);
    deduct(5);
  }

  // 3f) 空泛收尾 / 缺少具体信息
  const positive = countPatternHits(raw, POSITIVE_CONCLUSION_PATTERNS);
  if (positive.count) {
    push("generic_positive_ending", positive.count >= 2 ? "medium" : "minor", `出现空泛的乐观套话（${positive.samples.join("、")}）；用具体事实或一个可执行的下一步收尾`, positive.count);
    deduct(positive.count >= 2 ? 8 : 4);
  }
  const concreteNumbers = new Set(raw.match(/\d+(?:[.,]\d+)?/g) || []);
  if (words >= 350 && concreteNumbers.size < 2) {
    push("no_concrete_details", "minor", `具体数字/规格少于 2 个，读着空泛；把事实库里的参数、年限、认证等落到正文里`, concreteNumbers.size);
    deduct(5);
  }

  // 4) 标题模板感：编号标题占比、固定的总结/CTA 结尾
  const headingLines = [...raw.matchAll(/^#{2,3}\s+(.+)$/gm)].map((m) => m[1].trim());
  if (headingLines.length >= 3) {
    const numbered = headingLines.filter((h) => /^\d+[.)、]\s*/.test(h)).length;
    if (numbered / headingLines.length >= 0.5) {
      push("numbered_headings", "minor", `${numbered}/${headingLines.length} 个小标题带序号，容易显得模板化；改用自然短语或问题式标题`, numbered);
      deduct(6);
    }
  }
  const bodyHeadings = [...raw.matchAll(/^#{2}\s+(.+)$/gm)].map((m) => m[1].trim());
  if (bodyHeadings.length && CONCLUSION_HEADING_RE.test(bodyHeadings[bodyHeadings.length - 1])) {
    push("generic_conclusion_heading", "minor", `结尾小标题是「${bodyHeadings[bodyHeadings.length - 1]}」，每篇都总结很模板；可以去掉小标题直接自然收束`, 1);
    deduct(4);
  }
  if (paragraphs.length) {
    const last = paragraphs[paragraphs.length - 1];
    if (CTA_ENDING_RE.test(last) && (/\?\s*$/.test(last) || /(!|。|\.|\?)\s*$/.test(last) && last.split(/\s+/).length <= 45)) {
      push("formulaic_cta_ending", "minor", "结尾是固定的推销式 CTA 引导句；改成自然收束或一个实用提醒，别每篇都这么收尾", 1);
      deduct(4);
    }
  }

  // 5) 关键词堆砌
  const kw = String(keyword || "").replace(/\s+/g, " ").trim().toLowerCase();
  if (kw) {
    const kwTokens = kw.split(/\s+/).filter(Boolean).length;
    const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const hits = (lower.match(new RegExp(escaped, "g")) || []).length;
    const density = (hits * kwTokens) / words;
    if (hits >= 6 && density > 0.035) {
      push("keyword_stuffing", "high", `关键词「${kw}」出现 ${hits} 次（密度 ${(density * 100).toFixed(1)}%），堆砌感明显；正文自然出现 2–6 次即可`, hits);
      deduct(10);
    }
  }

  return { score, warnings, metrics: { words, paragraphs: paragraphs.length, sentences: sentences.length, cliches: clicheDistinct.length } };
}

/** 文风分低于阈值或有 high 级提醒时，值得让模型润色一轮（只润色一次，不改事实）。 */
export const STYLE_PASS_SCORE = 75;
export function styleNeedsRevision(style) {
  if (!style) return false;
  if (style.score < STYLE_PASS_SCORE) return true;
  return style.warnings.some((w) => w.severity === "high");
}

/* ------------------------------------------------------------------ */
/* 跨篇查重（字符 5-gram Jaccard；对带/不带空格语言都有效）               */
/* ------------------------------------------------------------------ */

export function normalizeComparableText(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^#{1,6}\s.*$/gm, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function textShingles(text, size = 5) {
  const s = normalizeComparableText(text);
  const set = new Set();
  for (let i = 0; i + size <= s.length; i += 1) set.add(s.slice(i, i + size));
  return set;
}

/** 两段正文的 Jaccard 相似度（0–1）。 */
export function textSimilarity(a, b, size = 5) {
  const sa = a instanceof Set ? a : textShingles(a, size);
  const sb = b instanceof Set ? b : textShingles(b, size);
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  const [small, big] = sa.size <= sb.size ? [sa, sb] : [sb, sa];
  for (const x of small) if (big.has(x)) inter += 1;
  const union = sa.size + sb.size - inter;
  return union > 0 ? inter / union : 0;
}

/** 找与正文最相似的一篇已有文章（existingArticles: [{slug,title,body}]）。 */
export function findMostSimilar(body, existingArticles = []) {
  const sh = textShingles(body);
  let best = null;
  for (const item of existingArticles || []) {
    if (!item || !item.body || String(item.body).trim().length < 80) continue;
    const score = textSimilarity(sh, item.body);
    if (!best || score > best.score) best = { slug: item.slug || "", title: item.title || "", score };
  }
  return best;
}

/* ------------------------------------------------------------------ */
/* 事实使用统计（优先用未用过/少用的事实，让每篇有新鲜信息）              */
/* ------------------------------------------------------------------ */

export function parseFactIds(value) {
  let list = value;
  if (typeof list === "string") list = list.split(/[,\s;]+/);
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map((x) => String(x || "").trim().toUpperCase()).filter((x) => /^F\d{3,}$/.test(x)))];
}

/** 根据已有文章（带 usedIds/evidence）统计每条事实被用过多少次。 */
export function computeFactUsage(articles = []) {
  const usage = new Map();
  for (const a of articles || []) {
    for (const id of parseFactIds(a?.used_fact_ids ?? a?.usedIds ?? a?.evidence)) {
      usage.set(id, (usage.get(id) || 0) + 1);
    }
  }
  return usage;
}

/** 把事实分成「没用过 / 少用（≤1 次）/ 常用」三档，方便写稿时轮换。 */
export function rankFactsByUsage(facts = [], usage = new Map()) {
  const fresh = [];
  const light = [];
  const heavy = [];
  for (const f of facts || []) {
    if (!f || !f.id) continue;
    const count = usage.get(f.id) || 0;
    if (count === 0) fresh.push(f.id);
    else if (count <= 1) light.push(f.id);
    else heavy.push(f.id);
  }
  return { fresh, light, heavy };
}
