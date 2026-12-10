/**
 * @file token-stats.js
 * @description 统一负责文本 Token 估算、API 官方推理 Token 提取及 AI 消息正文/思考 Token 拆分。
 * 保持纯逻辑零副作用，仅依赖集中管控的 regex.js，避免与 utils.js 等业务模块形成循环引用。
 */

import { regexPatterns } from '../regex.js?v=temp';

/**
 * 更准确地估算文本的 Token 数量（分别按代码块、英文数字分段、中文及其他字符加权估算）
 * @param {string} text - 待估算的原始文本
 * @returns {number} 估算的 Token 数量
 */
export function countTokens(text) {
    if (!text || typeof text !== 'string') return 0;

    const trimmed = text.trim();
    if (trimmed.length === 0) return 0;

    // 剥离 <think>/<thinking> 标签外壳本身，保留内部内容参与 Token 估算
    regexPatterns.thinkTag.lastIndex = 0;
    let normalizedText = trimmed.replace(regexPatterns.thinkTag, (_, __, inner) => inner || '');

    // 处理代码块，代码因标点与缩进密集，Token 密度高于普通自然语言
    let codeBlockCount = 0;
    regexPatterns.codeBlock.lastIndex = 0;
    normalizedText = normalizedText.replace(regexPatterns.codeBlock, (match) => {
        codeBlockCount += match.length / 3.5;
        return '';
    });

    // 分别统计英文数字与中文/标点字符
    regexPatterns.engTokenSegment.lastIndex = 0;
    const engMatches = normalizedText.match(regexPatterns.engTokenSegment) || [];
    const engTokens = engMatches.join(' ').length / 4.5;

    regexPatterns.engTokenSegment.lastIndex = 0;
    const nonEngText = normalizedText.replace(regexPatterns.engTokenSegment, '');
    const chineseTokens = nonEngText.length * 0.85;

    return Math.ceil(engTokens + chineseTokens + codeBlockCount);
}

/**
 * 从 API 返回的 usage 对象中提取官方推理/思考 Token 数
 * 兼容 OpenAI o 系列、DeepSeek 等常见厂商的嵌套与扁平字段命名
 * @param {object|null|undefined} usage - API 响应中的 usage 对象
 * @returns {number|null} 有限正整数或 null（未返回或无效时）
 */
export function extractUsageReasoningTokens(usage) {
    if (!usage || typeof usage !== 'object') return null;

    const candidates = [
        usage.completion_tokens_details?.reasoning_tokens,
        usage.output_tokens_details?.reasoning_tokens,
        usage.reasoning_tokens
    ];

    for (const val of candidates) {
        if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
            return Math.round(val);
        }
    }
    return null;
}

/**
 * 从 API 响应的 usage 或原生扩展字段中提取官方前缀缓存命中统计
 * — 为什么这么写 —
 * 1. 兼容主流大厂与本地引擎的多套字段命名：
 *    - OpenAI / Gemini / Qwen / 智谱 / SiliconFlow / 新版 llama-server: usage.prompt_tokens_details.cached_tokens
 *    - OpenAI Responses 风格: usage.input_tokens_details.cached_tokens
 *    - DeepSeek 官方: usage.prompt_cache_hit_tokens (+ prompt_cache_miss_tokens)
 *    - Anthropic Claude 及中转: usage.cache_read_input_tokens (+ cache_creation_input_tokens)
 *    - Moonshot / Kimi: usage.cached_tokens
 *    - llama.cpp (llama-server) 原生扩展: rawResponse.timings.cache_n (+ timings.prompt_n)
 * 2. 对于 Ollama 等未透出缓存字段的引擎，严格返回 null，绝不报错或展示虚假 0%。
 *
 * @param {object|null|undefined} usage - API 响应中的 usage 对象
 * @param {object|null|undefined} [rawResponse=null] - 可选的完整响应/SSE chunk 对象（用于兼容 llama.cpp timings）
 * @returns {{ promptTokens: number, cachedTokens: number, cacheHitRate: number }|null}
 */
export function extractUsageCacheStats(usage, rawResponse = null) {
    const u = (usage && typeof usage === 'object') ? usage : null;
    const timings = (rawResponse && typeof rawResponse === 'object' && rawResponse.timings && typeof rawResponse.timings === 'object')
        ? rawResponse.timings
        : null;

    const pickNonNegativeInt = (vals) => {
        for (const v of vals) {
            if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
                return Math.round(v);
            }
        }
        return null;
    };

    const cachedTokens = pickNonNegativeInt([
        u?.prompt_tokens_details?.cached_tokens,
        u?.input_tokens_details?.cached_tokens,
        u?.prompt_cache_hit_tokens,
        u?.cache_read_input_tokens,
        u?.cached_tokens,
        timings?.cache_n
    ]);

    // 未返回任何缓存字段（如 Ollama OpenAI 兼容端点或老旧中转）时静默返回 null
    if (cachedTokens === null) return null;

    let promptTokens = pickNonNegativeInt([
        u?.prompt_tokens,
        u?.input_tokens
    ]);

    // Claude 原生风格中 input_tokens 可能不含 cache_read / cache_creation，需校准总输入分母
    const cacheCreation = pickNonNegativeInt([u?.cache_creation_input_tokens]) || 0;
    if (promptTokens !== null && u && typeof u.cache_read_input_tokens === 'number' && promptTokens < cachedTokens) {
        promptTokens = promptTokens + cachedTokens + cacheCreation;
    }

    // DeepSeek 兜底：若仅返回 hit + miss
    if ((promptTokens === null || promptTokens <= 0) && u && typeof u.prompt_cache_miss_tokens === 'number' && Number.isFinite(u.prompt_cache_miss_tokens)) {
        promptTokens = cachedTokens + Math.max(0, Math.round(u.prompt_cache_miss_tokens));
    }

    // llama.cpp 原生 timings 兜底：总输入 = cache_n + prompt_n
    if ((promptTokens === null || promptTokens <= 0) && timings && typeof timings.prompt_n === 'number' && Number.isFinite(timings.prompt_n)) {
        promptTokens = cachedTokens + Math.max(0, Math.round(timings.prompt_n));
    }

    if (promptTokens === null || promptTokens <= 0) return null;

    const safeCached = Math.min(cachedTokens, promptTokens);
    const cacheHitRate = Math.round((safeCached / promptTokens) * 1000) / 10;

    return {
        promptTokens,
        cachedTokens: safeCached,
        cacheHitRate
    };
}

/**
 * 汇总当前分支所有已记录缓存统计的 AI 回复，计算累计前缀缓存命中率
 * @param {Array} messages - 分支消息数组
 * @returns {{ rounds: number, totalPromptTokens: number, totalCachedTokens: number, hitRate: number }|null}
 */
export function summarizeBranchCacheStats(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return null;

    let rounds = 0;
    let totalPromptTokens = 0;
    let totalCachedTokens = 0;

    for (const msg of messages) {
        if (!msg || msg.role !== 'assistant' || !msg.stats) continue;
        const pt = msg.stats.promptTokens;
        const ct = msg.stats.cachedTokens;
        if (typeof pt === 'number' && Number.isFinite(pt) && pt > 0 && typeof ct === 'number' && Number.isFinite(ct) && ct >= 0) {
            rounds++;
            totalPromptTokens += Math.round(pt);
            totalCachedTokens += Math.min(Math.round(ct), Math.round(pt));
        }
    }

    if (rounds === 0 || totalPromptTokens <= 0) return null;

    return {
        rounds,
        totalPromptTokens,
        totalCachedTokens,
        hitRate: Math.round((totalCachedTokens / totalPromptTokens) * 1000) / 10
    };
}

/**
 * 从消息文本中剥离思考标签，同时返回纯净正文与内联思考片段
 * 兼容多段 <think>/<thinking>、大小写标签以及开头未闭合的流式中断兜底
 * @param {string} rawContent - 消息原始 content 字符串
 * @returns {{ mainText: string, inlineThinkParts: string[] }}
 */
function stripAndCollectInlineThinking(rawContent) {
    if (!rawContent || typeof rawContent !== 'string') {
        return { mainText: '', inlineThinkParts: [] };
    }

    const inlineThinkParts = [];
    regexPatterns.thinkTag.lastIndex = 0;
    let mainText = rawContent.replace(regexPatterns.thinkTag, (_, __, inner) => {
        const trimmedInner = (inner || '').trim();
        if (trimmedInner) {
            inlineThinkParts.push(trimmedInner);
        }
        return '';
    });

    // 兜底：若消息开头仍存在未闭合的 <think>/<thinking>（如流式阶段或中断截断）
    regexPatterns.unclosedThinkLeading.lastIndex = 0;
    if (regexPatterns.unclosedThinkLeading.test(mainText)) {
        regexPatterns.thinkCloseTag.lastIndex = 0;
        const parts = mainText.split(regexPatterns.thinkCloseTag);
        if (parts.length > 1) {
            const leadingMatch = parts[0].match(regexPatterns.unclosedThinkLeadingExtract);
            const leadingInner = leadingMatch?.[1]?.trim();
            if (leadingInner) {
                inlineThinkParts.push(leadingInner);
            }
            mainText = parts.slice(1).join(' ');
        } else {
            const leadingMatch = mainText.match(regexPatterns.unclosedThinkLeadingExtract);
            const leadingInner = leadingMatch?.[1]?.trim();
            if (leadingInner) {
                inlineThinkParts.push(leadingInner);
            }
            mainText = '';
        }
    }

    return {
        mainText: mainText.trim(),
        inlineThinkParts
    };
}

/**
 * 统一拆分 AI 消息的正文与思考字符/Token 统计
 * 确保气泡页脚、思考区标题、顶栏会话徽章三处统计口径完全一致
 *
 * — 为什么这么写 —
 * 1. 先清理正文中的闭合/未闭合思考标签，确保 mainChars 永远只统计纯净正文；
 * 2. 思考文本优先读取结构化 reasoningParts / reasoning_content，不存在时再回退到内联剥离片段，防止重复累加；
 * 3. 若同时具备官方总输出与官方推理 Token，直接精准相减（并防部分异常代理返回 reasoning_tokens > completion_tokens 造成负数）；
 *    若仅有官方总输出，则按估算的正文与思考 Token 比例进行按权等比例分配，保证 mainTokens + thinkTokens 严格等于 totalTokens。
 *
 * @param {object} message - AI 消息对象
 * @returns {{
 *   totalTokens: number,
 *   mainTokens: number,
 *   thinkTokens: number,
 *   mainChars: number,
 *   thinkChars: number,
 *   hasThinking: boolean,
 *   isTotalOfficial: boolean,
 *   isThinkOfficial: boolean
 * }}
 */
export function splitAssistantTokens(message) {
    const rawContent = typeof message?.content === 'string' ? message.content : '';
    const { mainText, inlineThinkParts } = stripAndCollectInlineThinking(rawContent);

    let thinkText = '';
    if (Array.isArray(message?.reasoningParts) && message.reasoningParts.length > 0) {
        thinkText = message.reasoningParts.map(p => p?.content || '').filter(Boolean).join('\n');
    } else if (message?.reasoning_content && typeof message.reasoning_content === 'string' && message.reasoning_content.trim()) {
        thinkText = message.reasoning_content.trim();
    } else if (inlineThinkParts.length > 0) {
        thinkText = inlineThinkParts.join('\n');
    }

    const mainChars = mainText.length;
    const thinkChars = thinkText ? thinkText.length : 0;

    const calcMainTokens = countTokens(mainText);
    const calcThinkTokens = thinkText ? countTokens(thinkText) : 0;
    const calcTotalTokens = calcMainTokens + calcThinkTokens;

    const officialTotal = (message?.stats && typeof message.stats.tokenCount === 'number' && Number.isFinite(message.stats.tokenCount) && message.stats.tokenCount > 0)
        ? Math.round(message.stats.tokenCount)
        : null;
    const officialThink = (message?.stats && typeof message.stats.reasoningTokens === 'number' && Number.isFinite(message.stats.reasoningTokens) && message.stats.reasoningTokens > 0)
        ? Math.round(message.stats.reasoningTokens)
        : null;

    let totalTokens = 0;
    let mainTokens = 0;
    let thinkTokens = 0;
    let isTotalOfficial = false;
    let isThinkOfficial = false;

    if (officialTotal !== null && officialThink !== null) {
        if (officialThink <= officialTotal) {
            totalTokens = officialTotal;
            thinkTokens = officialThink;
            mainTokens = officialTotal - officialThink;
            isTotalOfficial = true;
            isThinkOfficial = true;
        } else {
            // 异常代理返回 reasoning_tokens 大于 completion_tokens 时防止倒扣为负数
            thinkTokens = officialThink;
            mainTokens = calcMainTokens;
            totalTokens = officialThink + calcMainTokens;
            isTotalOfficial = false;
            isThinkOfficial = true;
        }
    } else if (officialTotal !== null) {
        isTotalOfficial = true;
        totalTokens = officialTotal;
        if (thinkChars === 0) {
            mainTokens = officialTotal;
            thinkTokens = 0;
        } else if (calcTotalTokens > 0) {
            mainTokens = Math.round(officialTotal * (calcMainTokens / calcTotalTokens));
            thinkTokens = officialTotal - mainTokens;
        } else {
            mainTokens = officialTotal;
            thinkTokens = 0;
        }
    } else if (officialThink !== null) {
        thinkTokens = officialThink;
        mainTokens = calcMainTokens;
        totalTokens = officialThink + calcMainTokens;
        isThinkOfficial = true;
    } else {
        mainTokens = calcMainTokens;
        thinkTokens = calcThinkTokens;
        totalTokens = calcTotalTokens;
    }

    const hasThinking = thinkChars > 0 || thinkTokens > 0;

    return {
        totalTokens,
        mainTokens,
        thinkTokens,
        mainChars,
        thinkChars,
        hasThinking,
        isTotalOfficial,
        isThinkOfficial
    };
}
