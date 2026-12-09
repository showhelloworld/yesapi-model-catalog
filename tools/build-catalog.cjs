#!/usr/bin/env node
/**
 * 生成 YesAPI 模型思考强度目录（catalog.json）。
 *
 * 为什么要有这份目录
 * ------------------
 * 上游 `/v1/models` 只返回 id/type/display_name，**不返回推理能力**；
 * 插件又 import 不到 DSH asar 内的 pi-ai 目录。所以档位只能"抄一份"。
 * 抄一次到 GitHub，客户端首次配置时拉取，就不必为改档位重新编译了。
 *
 * 数据来源（按优先级）
 * --------------------
 * ① OpenRouter  https://openrouter.ai/api/v1/models
 *    每个模型带 reasoning.supported_efforts —— 这是"兼容网关实际接受哪些
 *    reasoning_effort 字面量"的最直接信号，优先采信。
 * ② models.dev  https://models.dev/api.json
 *    社区维护的模型元数据，reasoning_options[].values 给档位集合，
 *    canonical_model_id 给规范名。用于补齐 ① 未覆盖的模型。
 *
 * 产物（catalog/catalog.json）
 * ---------------------------
 * {
 *   "schemaVersion": 1,
 *   "updatedAt": "ISO8601",
 *   "sources": ["openrouter", "models.dev"],
 *   "stats": { ... },
 *   "models": { "<归一化 id>": ["minimal","low","high","max", "off"] },
 *   "nonReasoning": ["<归一化 id>", ...]
 * }
 *
 * 约定
 * ----
 *  - models 的 **key 是归一化 id**（见 normalizeId），插件查表前做同样归一化，
 *    这样网关改过名的模型（claude-fable-5-2 / gpt-5-4-1017）也能命中。
 *  - value 是**档位数组**；wire 值恒等于档位名（两源都如此），不单独存。
 *  - `off` 出现在数组里 = 允许关闭思考，发请求时不带 reasoning_effort 参数。
 *  - `none` / `disabled` 等词一并归一到 `off`。
 *  - nonReasoning = 两源都明确 reasoning:false 的模型，插件可据此**不显示菜单**。
 *
 * 重跑：node tools/build-catalog.cjs
 *       默认复用 /tmp 下已下载的缓存；加 --fetch 强制重新下载。
 */

const fs = require('node:fs')
const path = require('node:path')

const OUT = path.join(__dirname, '..', 'catalog', 'catalog.json')
const CONFLICT_OUT = path.join(__dirname, '..', 'catalog', 'conflicts.json')

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/models'
const MODELSDEV_URL = 'https://models.dev/api.json'
const CACHE_OR = '/tmp/openrouter.json'
const CACHE_MD = '/tmp/modelsdev.json'

/** DSH/pi-ai 认识的档位，按升级顺序（不含 off）。 */
const LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const LEVEL_ORDER = ['off', ...LEVELS]

/** 各源里表示"关闭思考"的词 → off。 */
const OFF_WORDS = new Set(['none', 'off', 'disabled', 'no', 'false', 'omit'])

/**
 * 明确"不是聊天推理模型"的功能词。
 *
 * 为什么需要白名单，而不是直接信 `reasoning:false`
 * -------------------------------------------------
 * models.dev 里的 `reasoning` 字段由**各家 provider 自行填写**，质量参差。
 * 实测：`grok-4` 被 helicone / llmgateway 标成 `reasoning:false`，但 Grok 4
 * 明明支持推理。若照单全收，客户端会**删掉本该有的思考强度菜单** ——
 * 这正是要修的 bug。
 *
 * 漏标的代价（退回内置目录判断）远小于误标的代价（菜单凭空消失），
 * 所以 nonReasoning 只收"从名字就能看出不可能有推理档位"的模型。
 */
const NON_REASONING_PATTERNS = [
  /embed/i, /-embed$/, /\bbge-/, /\be5-/, /jina-embed/,
  /whisper/, /transcrib/, /\btts\b/, /text-to-speech/, /speech/,
  /rerank/, /moderation/, /\bguard\b/, /-guard-/,
  /dall-e/, /dalle/, /gpt-image/, /stable-diffusion/, /-image\b/, /image-gen/,
  /sora/, /\bveo\b/, /kling/, /lyria/, /suno/, /-video\b/, /video-gen/,
  /-audio\b/, /voice/, /\bocr\b/, /-vision-only/,
]

/** id 是否像"非推理模型"（只看名字）。 */
function looksNonReasoning(id) {
  const s = String(id || '').toLowerCase()
  return NON_REASONING_PATTERNS.some((re) => re.test(s))
}


/**
 * 归一化模型 id —— 生成器与插件**必须用同一套规则**。
 *
 *   1. 小写、去空白
 *   2. `.` `_` `/` 空格 → `-`
 *   3. 去尾部日期： -20250716 / -2025-07-16 / -0716
 *   4. 去尾部 4 位年份
 *   5. 折叠连续 `-`，去首尾 `-`
 *
 * 刻意**不**删 -thinking / -reasoning / -pro 这类后缀：它们是能力信号，
 * 删了会把"思考版"和"非思考版"混成一个。
 * @param {string} id
 * @returns {string}
 */
function normalizeId(id) {
  let s = String(id || '').toLowerCase().trim()
  if (!s) return ''
  s = s.replace(/[._/ ]+/g, '-')
  s = s.replace(/-\d{8}$/, '')
  s = s.replace(/-\d{4}-\d{2}-\d{2}$/, '')
  s = s.replace(/-(19|20)\d{2}$/, '')
  s = s.replace(/-+/g, '-').replace(/^-|-$/g, '')
  return s
}

/**
 * 把一组源档位词收敛成 YesAPI 档位数组。
 * @param {string[]} words
 * @returns {string[]|null} 形如 ["off","low","high"]；无有效档位时 null
 */
function levelsFrom(words) {
  const set = new Set()
  for (const raw of words || []) {
    const w = String(raw || '').trim().toLowerCase()
    if (!w) continue
    if (OFF_WORDS.has(w)) { set.add('off'); continue }
    if (LEVELS.includes(w)) set.add(w)
  }
  if (![...set].some((l) => l !== 'off')) return null
  return LEVEL_ORDER.filter((l) => set.has(l))
}

function readCacheOrFetch(file, url) {
  if (fs.existsSync(file)) return Promise.resolve(JSON.parse(fs.readFileSync(file, 'utf8')))
  return fetch(url).then((res) => {
    if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`)
    return res.json().then((j) => { fs.writeFileSync(file, JSON.stringify(j)); return j })
  })
}

/** OpenRouter → [{id, canonical, levels, reasoning, known}] */
function fromOpenRouter(payload) {
  const rows = []
  for (const m of payload?.data || []) {
    const id = String(m.id || '')
    if (!id) continue
    const r = m.reasoning
    // OpenRouter 语义：reasoning 字段**存在** = 支持推理（哪怕没列档位）；
    // 字段缺失 = 未标注（≠ 不支持）。只有其余信息能佐证时才当非推理。
    rows.push({
      id,
      canonical: String(m.canonical_slug || id),
      levels: levelsFrom(r?.supported_efforts || []),
      reasoning: r !== undefined && r !== null ? true : undefined,
    })
  }
  return rows
}

/** models.dev → [{id, providerId, canonical, levels, reasoning}] */
function fromModelsDev(payload) {
  const rows = []
  for (const [prov, pv] of Object.entries(payload || {})) {
    for (const [mid, m] of Object.entries(pv?.models || {})) {
      const effortWords = (m.reasoning_options || [])
        .filter((o) => o?.type === 'effort')
        .flatMap((o) => o.values || [])
      rows.push({
        id: mid,
        providerId: `${prov}/${mid}`,
        canonical: String(m.canonical_model_id || mid),
        levels: levelsFrom(effortWords),
        // models.dev 的 reasoning 是显式布尔，可信
        reasoning: typeof m.reasoning === 'boolean' ? m.reasoning : undefined,
      })
    }
  }
  return rows
}

function main() {
  const forceFetch = process.argv.includes('--fetch')
  if (forceFetch) { for (const f of [CACHE_OR, CACHE_MD]) if (fs.existsSync(f)) fs.unlinkSync(f) }

  return Promise.all([
    readCacheOrFetch(CACHE_OR, OPENROUTER_URL),
    readCacheOrFetch(CACHE_MD, MODELSDEV_URL),
  ]).then(([or, md]) => {
    const models = {}          // 归一 id → 档位数组
    const nonReasoning = new Set()
    const conflicts = []
    /** OpenRouter 标了"支持推理"的归一 id：用来压过 models.dev 的 false */
    const openRouterReasoning = new Set()

    /** 写入档位；同 key 冲突时取档位更全的（并集），并记录。 */
    const put = (id, levels) => {
      if (!levels) return
      const key = normalizeId(id)
      if (!key) return
      const prev = models[key]
      const merged = prev ? LEVEL_ORDER.filter((l) => prev.includes(l) || levels.includes(l)) : levels
      if (prev && JSON.stringify(prev) !== JSON.stringify(merged)) {
        conflicts.push({ id: key, keptBefore: prev, incoming: levels, merged })
      }
      models[key] = merged
    }

    // ① OpenRouter 优先：先把它的档位铺满
    for (const r of fromOpenRouter(or)) {
      if (r.levels) put(r.canonical, r.levels)
      if (r.reasoning === true) openRouterReasoning.add(normalizeId(r.canonical))
    }
    // ② models.dev 补：仅当该 key 还没有档位时才用它的档位（避免拉低 OpenRouter 精度）
    for (const r of fromModelsDev(md)) {
      if (r.levels) {
        const key = normalizeId(r.canonical)
        if (key && !models[key]) put(r.canonical, r.levels)
        continue
      }
      // 只有**同时**满足下列条件才当"非推理"，避免误删菜单：
      //   · models.dev 明确说 false
      //   · OpenRouter 没说它支持推理
      //   · 名字本身就像非推理模型（embedding / tts / 图像 / 视频 …）
      const key = normalizeId(r.canonical)
      if (r.reasoning === false && key && !models[key] && !openRouterReasoning.has(key)
        && looksNonReasoning(key)) {
        nonReasoning.add(key)
      }
    }

    // 有档位的，就不算"不支持推理"
    for (const k of Object.keys(models)) nonReasoning.delete(k)

    const out = {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      sources: ['openrouter', 'models.dev'],
      stats: {
        models: Object.keys(models).length,
        nonReasoning: nonReasoning.size,
        conflicts: conflicts.length,
      },
      models,
      nonReasoning: [...nonReasoning].filter(Boolean).sort(),
    }
    fs.mkdirSync(path.dirname(OUT), { recursive: true })
    fs.writeFileSync(OUT, JSON.stringify(out, null, 0) + '\n')
    fs.writeFileSync(CONFLICT_OUT, JSON.stringify(conflicts, null, 2) + '\n')

    const bytes = fs.statSync(OUT).size
    console.log(`✓ ${OUT}  (${(bytes / 1024).toFixed(1)} KB)`)
    console.log(`  models=${out.stats.models}  nonReasoning=${out.stats.nonReasoning}  conflicts=${out.stats.conflicts}`)
  })
}

main().catch((err) => { console.error('✗', err.message); process.exit(1) })
