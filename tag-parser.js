/**
 * tag-parser.js — <motion .../> 标签解析与按句切分（纯 JS，无 DOM 依赖，可在 Node 中测试）
 *
 * 约定标签（放在句子前面或句子内部）：
 *   <motion mode="stroke" speed="40" depth="70" twist="20" intensity="55" emotion="whisper" transition="1200"/>
 */

export const MODES = Object.freeze(['idle', 'stroke', 'tease', 'orbit', 'deep', 'stop']);

/** 数值字段的安全范围（超出即钳制） */
export const NUMERIC_RANGES = Object.freeze({
    speed: [0, 100],
    depth: [0, 100],
    twist: [0, 100],
    intensity: [0, 100],
    transition: [0, 10000],
});

// 完整标签：自闭合 <motion .../> 或成对 <motion ...></motion>；属性里不允许出现 '<'
const TAG_SOURCE = String.raw`<motion\b([^<>]*?)(?:\/\s*>|>\s*<\/\s*motion\s*>)`;
// 流式输出中尚未闭合的尾部标签，例如 "<motion mode=\"str"
const PARTIAL_TAIL_SOURCE = String.raw`<\/?\s*m(?:o(?:t(?:i(?:o(?:n\b[^<>]*)?)?)?)?)?$|<motion\b[^<>]*$`;

const ATTR_RE = /([a-zA-Z_][\w-]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|“([^”]*)”|‘([^’]*)’|([^\s"'<>]+)))?/g;

export function motionTagRegex() {
    return new RegExp(TAG_SOURCE, 'gi');
}

function clampNumber(value, min, max) {
    const n = typeof value === 'number' ? value : parseFloat(String(value).replace(/[%％]$/, ''));
    if (!Number.isFinite(n)) return null;
    return Math.min(max, Math.max(min, n));
}

/**
 * 解析标签属性字符串。未知字段忽略，非法数值忽略，超范围数值钳制。
 * @param {string} attrText
 * @returns {Record<string, string|number>}
 */
export function parseMotionAttributes(attrText) {
    const out = {};
    if (typeof attrText !== 'string') return out;
    ATTR_RE.lastIndex = 0;
    let m;
    while ((m = ATTR_RE.exec(attrText)) !== null) {
        if (m[0] === '') { ATTR_RE.lastIndex++; continue; }
        const key = m[1].toLowerCase();
        const raw = m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6];
        if (raw === undefined) continue;
        if (key === 'mode') {
            const mode = raw.trim().toLowerCase();
            if (MODES.includes(mode)) out.mode = mode;
        } else if (key === 'emotion') {
            const emo = raw.trim().toLowerCase().slice(0, 40);
            if (emo) out.emotion = emo;
        } else if (Object.hasOwn(NUMERIC_RANGES, key)) {
            const [min, max] = NUMERIC_RANGES[key];
            const v = clampNumber(raw.trim(), min, max);
            if (v !== null) out[key] = key === 'transition' ? Math.round(v) : v;
        }
        // 其它字段一律忽略
    }
    return out;
}

/**
 * 解析单个标签文本。
 * @param {string} tag
 * @returns {Record<string, string|number>|null}
 */
export function parseMotionTag(tag) {
    if (typeof tag !== 'string') return null;
    const m = new RegExp('^' + TAG_SOURCE + '$', 'i').exec(tag.trim());
    if (!m) return null;
    return parseMotionAttributes(m[1]);
}

/**
 * 找出文本中所有完整的 motion 标签。
 * @param {string} text
 */
export function findMotionTags(text) {
    const result = [];
    if (typeof text !== 'string' || !text) return result;
    const re = motionTagRegex();
    let m;
    while ((m = re.exec(text)) !== null) {
        result.push({ index: m.index, end: m.index + m[0].length, raw: m[0], intent: parseMotionAttributes(m[1]) });
    }
    return result;
}

export function hasMotionTag(text) {
    return typeof text === 'string' && /<motion\b/i.test(text);
}

/**
 * 从文本中移除所有 motion 标签（含流式输出时末尾未闭合的半个标签）。
 * @param {string} text
 * @param {{partial?: boolean}} [options]
 */
export function stripMotionTags(text, { partial = true } = {}) {
    if (typeof text !== 'string' || !text) return text ?? '';
    let out = text.replace(motionTagRegex(), (m, _attrs, offset, whole) => {
        const before = whole[offset - 1];
        const after = whole[offset + m.length];
        // 英文单词中间的标签替换成空格，避免把两个单词粘在一起
        return before && after && /[A-Za-z0-9]/.test(before) && /[A-Za-z0-9]/.test(after) ? ' ' : '';
    });
    // 成对标签缺少闭合时的孤立 </motion>
    out = out.replace(/<\/\s*motion\s*>/gi, '');
    if (partial) out = out.replace(new RegExp(PARTIAL_TAIL_SOURCE, 'i'), '');
    return out;
}

/** 清理去掉标签后留下的多余空白 */
function tidyText(text) {
    return text
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n[ \t]+/g, '\n')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

export function cleanText(text) {
    return tidyText(stripMotionTags(text, { partial: false }));
}

const CJK_END = new Set(['。', '！', '？', '；', '…']);
const ASCII_END = new Set(['.', '!', '?', ';']);
const CLOSERS = new Set(['”', '’', '」', '』', '）', ')', '"', "'", ']', '】', '》']);

function isCjk(ch) {
    return !!ch && /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/.test(ch);
}

/**
 * 把一段纯文本按中英文句末标点 / 换行切成句子。
 * @param {string} text
 * @returns {string[]}
 */
export function splitSentences(text) {
    const sentences = [];
    if (typeof text !== 'string' || !text) return sentences;
    let buf = '';
    const push = () => {
        const s = buf.trim();
        if (s) sentences.push(s);
        buf = '';
    };
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '\n') { push(); continue; }
        buf += ch;
        let isEnd = false;
        if (CJK_END.has(ch)) {
            isEnd = true;
            while (i + 1 < text.length && (CJK_END.has(text[i + 1]) || CLOSERS.has(text[i + 1]))) buf += text[++i];
        } else if (ASCII_END.has(ch)) {
            const next = text[i + 1];
            const prev = text[i - 1];
            if (ch === '.' && /\d/.test(prev ?? '') && /\d/.test(next ?? '')) {
                isEnd = false; // 小数 3.14
            } else if (next === undefined || /\s/.test(next) || CLOSERS.has(next) || isCjk(next) || ASCII_END.has(next) || CJK_END.has(next)) {
                isEnd = true;
            }
            if (isEnd) {
                while (i + 1 < text.length && (ASCII_END.has(text[i + 1]) || CLOSERS.has(text[i + 1]) || CJK_END.has(text[i + 1]))) buf += text[++i];
            }
        }
        if (isEnd) push();
    }
    push();
    return sentences;
}

/**
 * 把角色回复切成播放片段，并把每个 <motion/> 关联到它所在/紧随其后的句子。
 * 没有自带标签的句子会继承之前最近一次的动作意图（motionInherited = true）。
 *
 * @param {string} text 原始回复（可含标签）
 */
export function splitIntoPlaybackSegments(text) {
    const src = typeof text === 'string' ? text : '';
    const tags = findMotionTags(src);

    const tokens = [];
    let cursor = 0;
    for (const t of tags) {
        if (t.index > cursor) tokens.push({ type: 'text', value: src.slice(cursor, t.index) });
        tokens.push({ type: 'gap', before: src[t.index - 1], after: src[t.end] });
        tokens.push({ type: 'tag', value: t });
        cursor = t.end;
    }
    if (cursor < src.length) tokens.push({ type: 'text', value: src.slice(cursor) });

    const segments = [];
    let pending = null;      // 尚未绑定到句子的标签（位于句首之前）
    let lastIntent = null;   // 最近一次出现的动作意图
    let lastEmotion = null;

    const emitSentence = (sentence, inlineIntent) => {
        const own = inlineIntent ?? pending;
        pending = null;
        let motion;
        let inherited = false;
        if (own) {
            motion = { ...(lastIntent ?? {}), ...own };
            lastIntent = motion;
            if (own.emotion) lastEmotion = own.emotion;
        } else {
            motion = lastIntent ? { ...lastIntent } : null;
            inherited = !!lastIntent;
        }
        const emotion = (own && own.emotion) || lastEmotion || null;
        segments.push({ text: sentence, motion, motionInherited: inherited, emotion });
    };

    let buf = '';
    let inlineIntent = null;
    const flushBuffer = (force) => {
        if (!buf) return;
        const parts = splitSentences(buf);
        const endsComplete = /[。！？；…!?;”’」』）)"']\s*$/.test(buf) || /\n\s*$/.test(buf);
        const complete = force || endsComplete ? parts : parts.slice(0, -1);
        for (const p of complete) {
            emitSentence(p, inlineIntent);
            inlineIntent = null;
        }
        if (complete.length < parts.length) {
            // 保留末尾空白，标签两侧的英文单词才不会粘连
            buf = parts[parts.length - 1] + (/\s$/.test(buf) ? ' ' : '');
        } else {
            buf = '';
        }
    };

    for (const tok of tokens) {
        if (tok.type === 'gap') {
            if (tok.before && tok.after && /[A-Za-z0-9]/.test(tok.before) && /[A-Za-z0-9]/.test(tok.after)) buf += ' ';
        } else if (tok.type === 'text') {
            buf += tok.value;
            flushBuffer(false);
        } else {
            const intent = tok.value.intent;
            const bufHasText = buf.trim().length > 0;
            if (bufHasText) {
                // 标签位于句子内部：先结束标签前已经完整的句子，剩余部分属于当前句
                flushBuffer(false);
                if (buf.trim().length > 0) {
                    inlineIntent = { ...(inlineIntent ?? {}), ...intent };
                } else {
                    pending = { ...(pending ?? {}), ...intent };
                }
            } else {
                buf = '';
                if (inlineIntent) inlineIntent = { ...inlineIntent, ...intent };
                else pending = { ...(pending ?? {}), ...intent };
            }
        }
    }
    flushBuffer(true);

    // 结尾处的标签：附着到最后一个片段；若没有任何文本，则生成一个纯动作片段
    const trailing = pending ?? inlineIntent;
    if (trailing) {
        if (segments.length) {
            const last = segments[segments.length - 1];
            last.motion = { ...(last.motion ?? {}), ...trailing };
            last.motionInherited = false;
            if (trailing.emotion) last.emotion = trailing.emotion;
        } else {
            segments.push({ text: '', motion: { ...trailing }, motionInherited: false, emotion: trailing.emotion ?? null, motionOnly: true });
        }
    }

    return { segments, cleanText: cleanText(src), tags: tags.map(t => t.intent) };
}

/**
 * 在已渲染的 DOM 子树中隐藏 <motion .../> 标签（只改文本节点，不改存储的聊天记录）。
 * 兼容标签被拆到多个文本节点、或被渲染成未知 <motion> 元素的情况。
 * @param {Node} root
 * @returns {boolean} 是否有改动
 */
export function hideMotionTagsInElement(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return false;
    let changed = false;
    for (const el of Array.from(root.querySelectorAll('motion'))) {
        el.remove();
        changed = true;
    }
    const doc = root.ownerDocument ?? root;
    const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
    const nodes = [];
    let n;
    while ((n = walker.nextNode())) nodes.push(n);
    if (!nodes.length) return changed;

    let joined = '';
    const spans = [];
    for (const node of nodes) {
        const start = joined.length;
        joined += node.nodeValue;
        spans.push({ node, start, end: joined.length });
    }
    if (!/<motion\b|<\/\s*motion/i.test(joined)) return changed;

    const ranges = [];
    const re = motionTagRegex();
    let m;
    while ((m = re.exec(joined)) !== null) ranges.push([m.index, m.index + m[0].length]);
    const closeRe = /<\/\s*motion\s*>/gi;
    while ((m = closeRe.exec(joined)) !== null) ranges.push([m.index, m.index + m[0].length]);
    const tail = new RegExp(PARTIAL_TAIL_SOURCE, 'i').exec(joined);
    if (tail && !ranges.some(([s, e]) => tail.index >= s && tail.index < e)) ranges.push([tail.index, joined.length]);
    if (!ranges.length) return changed;

    // 英文单词中间的标签删除后需插入空格，避免 Hello<motion/>world → Helloworld
    const spaceAt = new Set();
    for (const [s, e] of ranges) {
        const before = joined[s - 1];
        const after = joined[e];
        if (before && after && /[A-Za-z0-9]/.test(before) && /[A-Za-z0-9]/.test(after)) {
            spaceAt.add(s);
        }
    }

    for (const span of spans) {
        let value = span.node.nodeValue;
        let dirty = false;
        for (let r = ranges.length - 1; r >= 0; r--) {
            const [s, e] = ranges[r];
            const a = Math.max(s, span.start);
            const b = Math.min(e, span.end);
            if (a < b) {
                const insert = spaceAt.has(s) && a === s ? ' ' : '';
                value = value.slice(0, a - span.start) + insert + value.slice(b - span.start);
                dirty = true;
            }
        }
        if (dirty) {
            span.node.nodeValue = value;
            changed = true;
        }
    }
    return changed;
}
