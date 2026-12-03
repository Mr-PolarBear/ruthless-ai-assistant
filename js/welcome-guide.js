/**
 * @file welcome-guide.js
 * @description 新会话空状态下的动态交互式引导工作台（友情提醒卡片）。
 *
 * — 为什么这么写 —
 * 1. 独立模块封装，避免把大段引导 HTML、轮播定时器与快捷预设逻辑塞进 renderer.js。
 * 2. 仅在当前会话没有任何消息（activeBranch.length === 0）或未选会话时渲染，
 *    一旦发出第一条消息，renderChatMessages 清空 #chat-messages 并渲染真实气泡，卡片自动隐藏且零污染历史数据。
 * 3. 轮播定时器内置 DOM 存活检测 + destroyWelcomeGuide() 主动清理，防止切换会话或开始对话后发生定时器泄漏。
 * 4. 所有快捷设置（思考等级、专一问题预设、文案长期记忆预设）严格复用项目现有持久化与 UI 刷新链路。
 */

import { state } from './state.js?v=temp';
import { dom } from './dom.js?v=temp';
import { saveConversation } from './db.js?v=temp';
import { saveToLocalStorage } from './utils.js?v=temp';
import { notify, updateSessionTokenBadge } from './ui-updater.js?v=temp';
import { normalizeHideSummaryConfig } from './summary-manager.js?v=temp';
import {
    resolveReasoningProtocol,
    coerceEffortForProtocol,
    getProtocolConfig,
    syncReasoningEffortSelector
} from './reasoning-effort-manager.js?v=temp';

/** 本地存储键：是否折叠为精简模式 */
const COMPACT_STORAGE_KEY = 'ruthless_welcome_guide_compact';
/** 本地存储键：缓存对比面板是否展开 */
const CACHE_EXPAND_STORAGE_KEY = 'ruthless_welcome_guide_cache_open';
/** 温馨提示自动轮播间隔（毫秒） */
const TIP_ROTATE_INTERVAL_MS = 6500;

/**
 * Lucide 风格 SVG 图标集（严格遵循项目《图标使用指南》）
 */
const ICONS = {
    sparkles: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2L12 3z"></path><path d="M5 3v4"></path><path d="M19 17v4"></path><path d="M3 5h4"></path><path d="M17 19h4"></path></svg>`,
    zap: `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon></svg>`,
    sliders: `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="21" x2="4" y2="14"></line><line x1="4" y1="10" x2="4" y2="3"></line><line x1="12" y1="21" x2="12" y2="12"></line><line x1="12" y1="8" x2="12" y2="3"></line><line x1="20" y1="21" x2="20" y2="16"></line><line x1="20" y1="12" x2="20" y2="3"></line><line x1="1" y1="14" x2="7" y2="14"></line><line x1="9" y1="8" x2="15" y2="8"></line><line x1="17" y1="16" x2="23" y2="16"></line></svg>`,
    cpu: `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="2" ry="2"></rect><rect x="9" y="9" width="6" height="6"></rect><line x1="9" y1="1" x2="9" y2="4"></line><line x1="15" y1="1" x2="15" y2="4"></line><line x1="9" y1="20" x2="9" y2="23"></line><line x1="15" y1="20" x2="15" y2="23"></line><line x1="20" y1="9" x2="23" y2="9"></line><line x1="20" y1="14" x2="23" y2="14"></line><line x1="1" y1="9" x2="4" y2="9"></line><line x1="1" y1="14" x2="4" y2="14"></line></svg>`,
    eye: `<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>`,
    book: `<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"></path><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"></path></svg>`,
    user: `<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle></svg>`,
    layers: `<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2"></polygon><polyline points="2 17 12 22 22 17"></polyline><polyline points="2 12 12 17 22 12"></polyline></svg>`,
    pin: `<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="17" x2="12" y2="22"></line><path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z"></path></svg>`,
    info: `<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="16" x2="12" y2="12"></line><line x1="12" y1="8" x2="12.01" y2="8"></line></svg>`,
    database: `<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"></ellipse><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"></path><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"></path></svg>`,
    chevronLeft: `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"></polyline></svg>`,
    chevronRight: `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>`,
    chevronDown: `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>`,
    check: `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>`,
    minimize: `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 14 10 14 10 20"></polyline><polyline points="20 10 14 10 14 4"></polyline><line x1="14" y1="10" x2="21" y2="3"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>`,
    maximize: `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"></polyline><polyline points="9 21 3 21 3 15"></polyline><line x1="21" y1="3" x2="14" y2="10"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>`
};

/**
 * 温馨提示条目清单（支持动态轮播与一键展开全部）
 */
const WARM_TIPS = [
    {
        tag: '上下文控制',
        title: '控制 Tokens 规模，速度与质量兼得',
        content: '非多轮深度长对话，建议将实际发送 Tokens 保持在 40,000 以下（以 256K 上下文模型为例）；Tokens 越大，首字响应越慢且注意力越容易分散。'
    },
    {
        tag: '善用隐藏',
        title: '提问新话题前，及时隐藏无关旧楼层',
        content: '在同一会话切入新问题前，点击旧消息气泡上的「快速隐藏」按钮，减少无效上下文占用，可显著加快回复速度并提升回答精准度。'
    },
    {
        tag: '缓存避坑',
        title: '消息限制 ≥ 总结步长 + 保留楼层，缓存命中率最高',
        content: '开启自动总结与记忆注入时，若发送消息限制过小，每轮都会把最老可见楼层顶掉导致对话段前缀缓存失效。如每 20 楼总结并保留 10 楼，限制建议设 30~36 条。'
    },
    {
        tag: '专一聚焦',
        title: '专项问题建议置顶 + 限制发送 10~20 条',
        content: '若本会话专注某一具体主题（如 MySQL 调优、某模块排错），建议在左侧边栏置顶本会话，并点击顶栏小眼睛（隐藏与总结）将发送消息数量限制在 10~20 条以内。'
    },
    {
        tag: '发前透视',
        title: '随时查看真实发给模型的上下文与 Token 占比',
        content: '点击顶栏的 Tokens 徽章即可打开「模拟发送与提示词预览」，逐条核对角色、备忘录、记忆总结与对话历史的真实拼装顺序。',
        action: { label: '打开预览', type: 'open-token-preview' }
    },
    {
        tag: '无损重发',
        title: '善用「从此重发 / 编辑重发」开启新分支',
        content: '对某轮回答不满意时不必删除记录，直接点击消息操作栏的编辑或重发即可新建对话分支，并支持按时间线智能回滚对应的历史记忆快照。'
    },
    {
        tag: '快捷附件',
        title: '拖拽文件或 Ctrl+V 粘贴截图即可直接提问',
        content: '支持直接将代码文件、图片、PDF、Word、Excel、PPT 拖入聊天窗口，或在输入框直接粘贴截图作为附件发送。'
    }
];

/** 模块运行期状态 */
let tipTimerId = null;
let currentTipIndex = 0;
let isTipPaused = false;
let isAllTipsExpanded = false;
let activeContainerRef = null;

/**
 * 清理新会话引导模块的轮播定时器，防止切换会话或开始对话后泄漏
 */
export function destroyWelcomeGuide() {
    if (tipTimerId) {
        clearInterval(tipTimerId);
        tipTimerId = null;
    }
    activeContainerRef = null;
}

/**
 * 读取持久化布尔开关
 * @param {string} key - localStorage 键名
 * @param {boolean} defaultVal - 默认值
 * @returns {boolean}
 */
function readBoolPref(key, defaultVal = false) {
    try {
        const val = localStorage.getItem(key);
        if (val === null) return defaultVal;
        return val === '1';
    } catch {
        return defaultVal;
    }
}

/**
 * 写入持久化布尔开关
 * @param {string} key - localStorage 键名
 * @param {boolean} val - 布尔值
 */
function writeBoolPref(key, val) {
    try {
        localStorage.setItem(key, val ? '1' : '0');
    } catch {
        // 忽略隐私模式下 localStorage 写入异常
    }
}

/**
 * 安全转义 HTML 文本，防止 XSS
 * @param {string} text - 原始文本
 * @returns {string}
 */
function escapeHtml(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * 汇总当前会话的配置快照，用于动态渲染状态胶囊与高亮对应档位
 * @returns {object}
 */
function getCurrentSessionSnapshot() {
    const convId = state.currentConversationId;
    const conv = convId && state.conversations ? state.conversations[convId] : null;
    const apiId = (conv && conv.apiEndpointId) || state.currentApiId || (dom.apiSelector ? dom.apiSelector.value : '');
    const apiEndpoint = apiId && state.apiEndpoints ? state.apiEndpoints[apiId] : null;

    // 1. 当前模型名
    const modelName = (conv && conv.model)
        || (dom.modelSelector && dom.modelSelector.value && !dom.modelSelector.value.startsWith('__') ? dom.modelSelector.value : '')
        || (apiEndpoint && apiEndpoint.model)
        || '未选模型';

    // 2. 当前思考协议与思考等级
    const protocol = resolveReasoningProtocol(conv, apiEndpoint);
    const protocolCfg = getProtocolConfig(protocol);
    const rawEffort = (conv && typeof conv.reasoningEffort === 'string') ? conv.reasoningEffort : '';
    const effortVal = coerceEffortForProtocol(rawEffort, protocol);
    const effortItem = protocolCfg.efforts.find(e => e.value === effortVal);
    const effortLabel = effortItem ? effortItem.label : (effortVal || '默认');

    // 映射到 3 档场景卡：fast / balanced / deep / ''
    let matchedTier = '';
    if (effortVal === 'none' || effortVal === 'off' || effortVal === 'low') {
        matchedTier = 'fast';
    } else if (effortVal === 'medium') {
        matchedTier = 'balanced';
    } else if (effortVal === 'high' || effortVal === 'xhigh' || effortVal === 'max' || effortVal === 'enabled') {
        matchedTier = 'deep';
    }

    // 3. 当前角色
    const personaId = (conv && conv.personaId) || (dom.personaSelector ? dom.personaSelector.value : 'default');
    const personaName = (personaId && personaId !== 'default' && state.personas && state.personas[personaId])
        ? state.personas[personaId].name
        : '无角色 (默认)';

    // 4. 当前启用的备忘录条目数
    let enabledWorldBookCount = 0;
    const wbList = (conv && Array.isArray(conv.worldBook)) ? conv.worldBook : [];
    if (wbList.length > 0) {
        enabledWorldBookCount = wbList.filter(e => e && e.enabled !== false).length;
    } else if (Array.isArray(state.worldBookEntries)) {
        enabledWorldBookCount = state.worldBookEntries.filter(e => e && e.enabled !== false).length;
    }

    // 5. 当前隐藏与总结配置
    const rawHideSummary = (convId && state.hideSummary && state.hideSummary[convId]) ? state.hideSummary[convId] : {};
    const hideCfg = normalizeHideSummaryConfig(rawHideSummary);
    const modeLabelMap = {
        recursive: '递归滚动',
        append: '列表拼接',
        table: '结构双表'
    };

    return {
        hasConv: !!conv,
        convId,
        conv,
        apiEndpoint,
        protocol,
        modelName,
        effortVal,
        effortLabel,
        matchedTier,
        personaName,
        enabledWorldBookCount,
        hideCfg,
        memoryModeLabel: modeLabelMap[hideCfg.memoryMode] || '递归滚动'
    };
}

/**
 * 确保当前存在可写入配置的活跃会话；若停留在无会话欢迎页则自动静默创建新会话
 * @returns {Promise<object|null>} 更新后的会话快照
 */
async function ensureActiveConversationSnapshot() {
    let snap = getCurrentSessionSnapshot();
    if (snap.hasConv) return snap;

    // — 为什么这么写 —
    // 刚进入首页处于“无会话欢迎页”时 state.currentConversationId 为 null，
    // 直接复用 main.js 的 createNewConversation({ switchView: false }) 自动静默建会话，
    // 让用户无需先手动点「新的对话」即可直接套用思考等级或长短对话预设。
    try {
        const mainMod = await import('./main.js?v=temp');
        if (typeof mainMod.createNewConversation === 'function') {
            const created = await mainMod.createNewConversation({ switchView: false, resetPersona: false });
            if (created) {
                const sidebarMod = await import('./sidebar.js?v=temp');
                if (typeof sidebarMod.renderConversationList === 'function') {
                    sidebarMod.renderConversationList();
                }
                snap = getCurrentSessionSnapshot();
                if (snap.hasConv) return snap;
            }
        }
    } catch (err) {
        console.error('[welcome-guide] 自动创建新会话失败:', err);
    }

    notify.warning('自动创建新会话失败，请先点击左侧「新的对话」后再试。');
    return null;
}

/**
 * 一键设置当前会话的思考等级（自动兼容当前协议，与三联浮层完全同源持久化）
 * @param {string} targetEffort - 目标档位（如 'none' | 'low' | 'medium' | 'high'）
 * @param {string} sceneLabel - 场景提示名
 */
async function applyThinkingTier(targetEffort, sceneLabel) {
    const snap = await ensureActiveConversationSnapshot();
    if (!snap) return;

    // 布尔开关协议（如 Qwen3 enable_thinking）仅有 none / enabled，做友好映射
    let desired = targetEffort;
    if (snap.protocol === 'enable_thinking' || snap.protocol === 'thinking_type') {
        desired = (targetEffort === 'none' || targetEffort === 'off') ? 'none' : 'enabled';
    }

    const coerced = coerceEffortForProtocol(desired, snap.protocol);
    snap.conv.reasoningEffort = coerced;
    await saveConversation(snap.conv.id, snap.conv);
    saveToLocalStorage();
    syncReasoningEffortSelector(snap.conv, snap.apiEndpoint);

    const protocolCfg = getProtocolConfig(snap.protocol);
    const item = protocolCfg.efforts.find(e => e.value === coerced);
    notify.success(`已切换为「${sceneLabel}」· 思考等级：${item ? item.label : (coerced || '默认')}`, 2000);
    refreshWelcomeGuideState();
}

/**
 * 一键应用隐藏与总结推荐预设，并同步落盘、刷新顶栏小眼睛角标与 Token 徽章
 * @param {'focused' | 'long_memory'} presetKey - 预设标识
 */
async function applySummaryPreset(presetKey) {
    const snap = await ensureActiveConversationSnapshot();
    if (!snap) return;

    const convId = snap.convId;
    const prev = (state.hideSummary && state.hideSummary[convId]) ? state.hideSummary[convId] : {};
    let patch = {};
    let toastMsg = '';

    if (presetKey === 'focused') {
        // 专一问题聚焦模式：限制发送最近 15 条可见消息（10~20 区间），关闭自动记忆总结保持轻快
        patch = {
            enabled: false,
            autoSummaryEnabled: false,
            messageLimit: 15
        };
        toastMsg = '已应用「专一问题聚焦」：发送消息限制 15 条（建议顺手在左侧置顶本会话）';
    } else if (presetKey === 'long_memory') {
        // 文案长期记忆黄金缓存配置：
        // 启用记忆注入 + 列表拼接（前缀缓存最优）+ 限制 30 条 + 每隔 20 楼自动总结 + 自动隐藏并保留最后 10 楼 + 携带角色
        patch = {
            enabled: true,
            memoryMode: 'append',
            messageLimit: 30,
            autoSummaryEnabled: true,
            autoSummaryType: 'floors',
            autoSummaryFloorInterval: 20,
            dropSummarizedFloors: true,
            keepRecentFloors: true,
            keepRecentFloorsCount: 10,
            withRole: true,
            withWorldBook: prev.withWorldBook === true
        };
        toastMsg = '已应用「文案长期记忆」：列表拼接 + 记忆注入 + 限 30 条 + 每 20 楼总结(留 10 楼) + 携带角色';
    } else {
        return;
    }

    // 标准化后同时写入 state.hideSummary 与当前会话对象，与 main.js 的 setHideSummaryForConversation 保持一致
    const merged = normalizeHideSummaryConfig({ ...prev, ...patch });
    if (!state.hideSummary) state.hideSummary = {};
    state.hideSummary[convId] = merged;
    snap.conv.hideSummary = merged;

    await saveConversation(convId, snap.conv);
    saveToLocalStorage();

    if (window.updateHideSummaryBtnColor) {
        window.updateHideSummaryBtnColor();
    }
    if (typeof updateSessionTokenBadge === 'function') {
        updateSessionTokenBadge();
    }

    notify.success(toastMsg, 2600);
    refreshWelcomeGuideState();
}

/**
 * 刷新当前欢迎引导卡片中的实时状态胶囊、档位高亮与预设激活状态（无闪烁局部更新）
 */
export function refreshWelcomeGuideState() {
    const root = activeContainerRef && document.body.contains(activeContainerRef)
        ? activeContainerRef
        : document.getElementById('welcome-guide-root');
    if (!root) return;

    const snap = getCurrentSessionSnapshot();

    // 1. 更新状态胶囊文字
    const modelEl = root.querySelector('[data-status-field="model"]');
    const personaEl = root.querySelector('[data-status-field="persona"]');
    const wbEl = root.querySelector('[data-status-field="worldbook"]');
    const memoryEl = root.querySelector('[data-status-field="memory"]');

    if (modelEl) modelEl.textContent = `${snap.modelName} · 思考:${snap.effortLabel}`;
    if (personaEl) personaEl.textContent = snap.personaName;
    if (wbEl) wbEl.textContent = snap.enabledWorldBookCount > 0 ? `备忘录 ${snap.enabledWorldBookCount} 条` : '备忘录 未启用';

    if (memoryEl) {
        const limitText = snap.hideCfg.messageLimit > 0 ? `限 ${snap.hideCfg.messageLimit} 条` : '不限条数';
        memoryEl.textContent = snap.hideCfg.enabled
            ? `记忆:${snap.memoryModeLabel} · ${limitText}`
            : `记忆关闭 · ${limitText}`;
    }

    // 2. 更新三档场景卡高亮
    root.querySelectorAll('.wg-tier-card').forEach(card => {
        const tier = card.dataset.tier;
        const isMatched = !!snap.matchedTier && tier === snap.matchedTier;
        card.classList.toggle('is-active', isMatched);
    });

    // 3. 更新预设卡片激活态
    const focusedCard = root.querySelector('[data-preset-card="focused"]');
    const longMemCard = root.querySelector('[data-preset-card="long_memory"]');
    if (focusedCard) {
        const isFocusedActive = !snap.hideCfg.enabled && snap.hideCfg.messageLimit >= 10 && snap.hideCfg.messageLimit <= 20;
        focusedCard.classList.toggle('is-active', isFocusedActive);
    }
    if (longMemCard) {
        const isLongMemActive = snap.hideCfg.enabled && snap.hideCfg.autoSummaryEnabled && snap.hideCfg.memoryMode === 'append';
        longMemCard.classList.toggle('is-active', isLongMemActive);
    }
}

/**
 * 渲染单条温馨提示到轮播区域
 * @param {HTMLElement} root - 引导组件根节点
 * @param {number} index - 提示索引
 */
function renderActiveTip(root, index) {
    if (!root) return;
    currentTipIndex = ((index % WARM_TIPS.length) + WARM_TIPS.length) % WARM_TIPS.length;
    const tip = WARM_TIPS[currentTipIndex];

    const badgeEl = root.querySelector('.wg-tip-tag');
    const titleEl = root.querySelector('.wg-tip-title');
    const descEl = root.querySelector('.wg-tip-desc');
    const counterEl = root.querySelector('.wg-tip-counter');
    const actionHost = root.querySelector('.wg-tip-inline-action');
    const bodyEl = root.querySelector('.wg-tip-carousel-body');

    if (badgeEl) badgeEl.textContent = tip.tag;
    if (titleEl) titleEl.textContent = tip.title;
    if (descEl) descEl.textContent = tip.content;
    if (counterEl) counterEl.textContent = `${currentTipIndex + 1} / ${WARM_TIPS.length}`;

    if (actionHost) {
        actionHost.innerHTML = '';
        if (tip.action) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'wg-inline-link-btn';
            btn.dataset.wgAction = tip.action.type;
            btn.textContent = tip.action.label;
            actionHost.appendChild(btn);
        }
    }

    // 重置微动画以提供柔和的切换反馈
    if (bodyEl) {
        bodyEl.classList.remove('is-switching');
        void bodyEl.offsetWidth;
        bodyEl.classList.add('is-switching');
    }

    // 同步指示点
    root.querySelectorAll('.wg-tip-dot').forEach((dot, idx) => {
        dot.classList.toggle('is-active', idx === currentTipIndex);
    });
}

/**
 * 启动温馨提示自动轮播
 * @param {HTMLElement} root - 引导组件根节点
 */
function startTipRotation(root) {
    if (tipTimerId) {
        clearInterval(tipTimerId);
        tipTimerId = null;
    }

    tipTimerId = setInterval(() => {
        // 若引导节点已因开始对话被移除，自动销毁定时器
        if (!root || !document.body.contains(root)) {
            destroyWelcomeGuide();
            return;
        }
        if (isTipPaused || isAllTipsExpanded || root.classList.contains('is-compact')) {
            return;
        }
        renderActiveTip(root, currentTipIndex + 1);
    }, TIP_ROTATE_INTERVAL_MS);
}

/**
 * 渲染新会话动态交互式引导卡片到聊天容器
 * @param {HTMLElement} container - 目标容器（默认 dom.chatMessages）
 * @param {string} [subtitleText] - 可选副标题文案
 */
export function renderWelcomeGuide(container = dom.chatMessages, subtitleText = '') {
    if (!container) return;

    // 清理上一轮定时器，防止重复挂载
    destroyWelcomeGuide();

    const snap = getCurrentSessionSnapshot();
    const isCompact = readBoolPref(COMPACT_STORAGE_KEY, false);
    const isCacheOpen = readBoolPref(CACHE_EXPAND_STORAGE_KEY, false);
    isAllTipsExpanded = false;
    isTipPaused = false;

    const subtitle = subtitleText && subtitleText.trim()
        ? subtitleText.trim()
        : (snap.hasConv
            ? '发送第一条消息后本引导自动隐藏，随时可通过顶栏与底栏调整配置'
            : '请先选择模型或新建对话，开始你的高效工作流');

    const dotsHtml = WARM_TIPS.map((t, idx) =>
        `<button type="button" class="wg-tip-dot${idx === currentTipIndex ? ' is-active' : ''}" data-wg-tip-index="${idx}" title="${escapeHtml(t.title)}" aria-label="第 ${idx + 1} 条提示"></button>`
    ).join('');

    const allTipsListHtml = WARM_TIPS.map((t, idx) => `
        <li class="wg-all-tip-item">
            <span class="wg-all-tip-num">${idx + 1}</span>
            <div class="wg-all-tip-content">
                <div class="wg-all-tip-head">
                    <span class="wg-tip-tag">${escapeHtml(t.tag)}</span>
                    <strong>${escapeHtml(t.title)}</strong>
                </div>
                <p>${escapeHtml(t.content)}</p>
            </div>
        </li>
    `).join('');

    const root = document.createElement('section');
    root.id = 'welcome-guide-root';
    root.className = `welcome-guide${isCompact ? ' is-compact' : ''}`;
    root.setAttribute('aria-label', '新会话使用指南与快捷配置');

    root.innerHTML = `
        <div class="wg-shell">
            <!-- 顶部标题 + 精简模式开关 -->
            <header class="wg-header">
                <div class="wg-title-group">
                    <span class="wg-logo-badge" aria-hidden="true">${ICONS.sparkles}</span>
                    <div class="wg-title-text">
                        <h2 class="wg-title">新会话友情提醒</h2>
                        <p class="wg-subtitle">${escapeHtml(subtitle)}</p>
                    </div>
                </div>
                <button type="button" class="wg-compact-toggle" data-wg-action="toggle-compact" title="${isCompact ? '展开完整引导卡片' : '收起为精简提示条'}">
                    <span class="wg-compact-icon">${isCompact ? ICONS.maximize : ICONS.minimize}</span>
                    <span class="wg-compact-label">${isCompact ? '展开指南' : '精简模式'}</span>
                </button>
            </header>

            <!-- 实时会话状态胶囊条（每项均可点击直达对应设置） -->
            <div class="wg-status-bar" role="group" aria-label="当前会话状态">
                <button type="button" class="wg-status-pill" data-wg-action="open-reasoning" title="点击配置 API、模型与思考等级">
                    <span class="wg-pill-icon">${ICONS.cpu}</span>
                    <span class="wg-pill-text" data-status-field="model"></span>
                </button>
                <button type="button" class="wg-status-pill" data-wg-action="open-persona" title="点击管理或切换角色">
                    <span class="wg-pill-icon">${ICONS.user}</span>
                    <span class="wg-pill-text" data-status-field="persona"></span>
                </button>
                <button type="button" class="wg-status-pill" data-wg-action="open-worldbook" title="点击管理当前会话备忘录">
                    <span class="wg-pill-icon">${ICONS.book}</span>
                    <span class="wg-pill-text" data-status-field="worldbook"></span>
                </button>
                <button type="button" class="wg-status-pill" data-wg-action="open-hide-summary" title="点击打开隐藏与总结配置">
                    <span class="wg-pill-icon">${ICONS.eye}</span>
                    <span class="wg-pill-text" data-status-field="memory"></span>
                </button>
            </div>

            <!-- 可折叠主体区域 -->
            <div class="wg-collapsible-body">
                <!-- 一、三档思考场景模式 -->
                <div class="wg-section">
                    <div class="wg-section-head">
                        <span class="wg-section-title">按场景选模型与思考强度</span>
                        <span class="wg-section-hint">点击下方按钮可直接切换当前会话思考等级</span>
                    </div>
                    <div class="wg-tier-grid">
                        <article class="wg-tier-card wg-tier-fast" data-tier="fast">
                            <div class="wg-tier-top">
                                <span class="wg-tier-icon">${ICONS.zap}</span>
                                <span class="wg-tier-name">1. 快速问答</span>
                                <span class="wg-tier-active-badge">${ICONS.check} 当前</span>
                            </div>
                            <p class="wg-tier-desc">选轻快模型，思考设为 <strong>关闭 / 低</strong>；适合简单问答、翻译、查语法、短句润色等极速场景。</p>
                            <div class="wg-tier-actions">
                                <button type="button" class="wg-mini-btn" data-wg-action="set-effort" data-effort="none" data-label="快速问答">关闭思考</button>
                                <button type="button" class="wg-mini-btn" data-wg-action="set-effort" data-effort="low" data-label="快速问答">低思考</button>
                            </div>
                        </article>

                        <article class="wg-tier-card wg-tier-balanced" data-tier="balanced">
                            <div class="wg-tier-top">
                                <span class="wg-tier-icon">${ICONS.sliders}</span>
                                <span class="wg-tier-name">2. 中等严谨</span>
                                <span class="wg-tier-active-badge">${ICONS.check} 当前</span>
                            </div>
                            <p class="wg-tier-desc">选主力均衡模型，思考设为 <strong>中</strong>；适合日常编码、技术排错、文档撰写与常规多轮协作。</p>
                            <div class="wg-tier-actions">
                                <button type="button" class="wg-mini-btn" data-wg-action="set-effort" data-effort="medium" data-label="中等严谨">设为中思考</button>
                            </div>
                        </article>

                        <article class="wg-tier-card wg-tier-deep" data-tier="deep">
                            <div class="wg-tier-top">
                                <span class="wg-tier-icon">${ICONS.cpu}</span>
                                <span class="wg-tier-name">3. 深度思考</span>
                                <span class="wg-tier-active-badge">${ICONS.check} 当前</span>
                            </div>
                            <p class="wg-tier-desc">选旗舰推理模型，思考设为 <strong>高 / 超高</strong>；适合复杂架构设计、疑难根因分析与长线严谨推演。</p>
                            <div class="wg-tier-actions">
                                <button type="button" class="wg-mini-btn" data-wg-action="set-effort" data-effort="high" data-label="深度思考">设为高思考</button>
                                <button type="button" class="wg-mini-btn wg-mini-btn-ghost" data-wg-action="open-reasoning">选模型</button>
                            </div>
                        </article>
                    </div>
                </div>

                <!-- 二、高频上下文策略一键预设 -->
                <div class="wg-section">
                    <div class="wg-section-head">
                        <span class="wg-section-title">长短对话推荐配置</span>
                        <span class="wg-section-hint">一键写入当前会话的「隐藏与总结」参数</span>
                    </div>
                    <div class="wg-preset-grid">
                        <article class="wg-preset-card" data-preset-card="focused">
                            <div class="wg-preset-head">
                                <span class="wg-preset-icon">${ICONS.pin}</span>
                                <strong>专一问题聚焦（如 MySQL / 单模块排错）</strong>
                                <span class="wg-preset-badge">已生效</span>
                            </div>
                            <p class="wg-preset-desc">建议在左侧边栏<strong>置顶本会话</strong>，并将发送消息数量限制在 <strong>10~20 条</strong>，保持上下文干净响应快。</p>
                            <div class="wg-preset-actions">
                                <button type="button" class="wg-preset-btn" data-wg-action="apply-preset" data-preset="focused">一键应用（限 15 条）</button>
                                <button type="button" class="wg-mini-btn wg-mini-btn-ghost" data-wg-action="open-hide-summary">自定义</button>
                            </div>
                        </article>

                        <article class="wg-preset-card" data-preset-card="long_memory">
                            <div class="wg-preset-head">
                                <span class="wg-preset-icon">${ICONS.layers}</span>
                                <strong>文案 / 长线深度记忆（缓存优化推荐）</strong>
                                <span class="wg-preset-badge">已生效</span>
                            </div>
                            <p class="wg-preset-desc"><strong>记忆注入</strong> + <strong>列表拼接</strong> + 消息限制 <strong>30 条</strong> + 每隔 <strong>20 楼</strong>（10 轮）总结 + 归档保留 <strong>10 楼</strong> + 携带角色（建议）/ 备忘录（可选）。</p>
                            <div class="wg-preset-actions">
                                <button type="button" class="wg-preset-btn wg-preset-btn-primary" data-wg-action="apply-preset" data-preset="long_memory">一键应用推荐配置</button>
                                <button type="button" class="wg-mini-btn wg-mini-btn-ghost" data-wg-action="open-hide-summary">微调参数</button>
                            </div>
                        </article>
                    </div>
                </div>

                <!-- 三、温馨提示动态轮播条 -->
                <div class="wg-tips-box">
                    <div class="wg-tips-bar">
                        <div class="wg-tips-label">
                            <span class="wg-tips-icon">${ICONS.info}</span>
                            <span>温馨提示</span>
                            <span class="wg-tip-counter">1 / ${WARM_TIPS.length}</span>
                        </div>
                        <div class="wg-tips-controls">
                            <div class="wg-tip-dots">${dotsHtml}</div>
                            <button type="button" class="wg-icon-btn" data-wg-action="prev-tip" title="上一条提示" aria-label="上一条提示">${ICONS.chevronLeft}</button>
                            <button type="button" class="wg-icon-btn" data-wg-action="next-tip" title="下一条提示" aria-label="下一条提示">${ICONS.chevronRight}</button>
                            <button type="button" class="wg-text-toggle-btn" data-wg-action="toggle-all-tips">展开全部</button>
                        </div>
                    </div>
                    <div class="wg-tip-carousel-body">
                        <div class="wg-tip-line">
                            <span class="wg-tip-tag"></span>
                            <strong class="wg-tip-title"></strong>
                            <span class="wg-tip-inline-action"></span>
                        </div>
                        <p class="wg-tip-desc"></p>
                    </div>
                    <ul class="wg-all-tips-list wg-hidden">${allTipsListHtml}</ul>
                </div>

                <!-- 四、三种总结模式前缀缓存对比（可折叠） -->
                <div class="wg-cache-card${isCacheOpen ? ' is-open' : ''}">
                    <button type="button" class="wg-cache-toggle" data-wg-action="toggle-cache" aria-expanded="${isCacheOpen ? 'true' : 'false'}">
                        <span class="wg-cache-title-wrap">
                            <span class="wg-cache-icon">${ICONS.database}</span>
                            <span>总结模式前缀缓存（Prefix Cache）对比</span>
                            <span class="wg-best-pill">列表拼接缓存最优</span>
                        </span>
                        <span class="wg-cache-chevron">${ICONS.chevronDown}</span>
                    </button>
                    <div class="wg-cache-body">
                        <p class="wg-cache-lead">
                            本系统上下文发送顺序为 <code>角色 → MCP → 备忘录 → 长期记忆总结 → 可见对话</code>。大模型前缀缓存要求从头逐 Token 一字不差才能命中（通常省 50%~90% 费用并大幅降低首字延迟）：
                        </p>
                        <div class="wg-cache-table-wrap">
                            <table class="wg-cache-table">
                                <thead>
                                    <tr>
                                        <th>总结模式</th>
                                        <th>新总结时的文本变化</th>
                                        <th>缓存命中</th>
                                        <th>推荐场景</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    <tr class="wg-row-best">
                                        <td><strong>列表拼接</strong></td>
                                        <td>仅在历史阶段卡片<strong>末尾追加</strong>新阶段，前文一字不动</td>
                                        <td><span class="wg-rating wg-rating-best">最优</span></td>
                                        <td>追求低成本、快响应的长对话与文案连载</td>
                                    </tr>
                                    <tr>
                                        <td><strong>结构双表</strong></td>
                                        <td>仅追加事件时前半段命中；修改旧行或更新实体表后失效</td>
                                        <td><span class="wg-rating wg-rating-mid">中等</span></td>
                                        <td>多角色、复杂世界观与道具状态强一致推演</td>
                                    </tr>
                                    <tr>
                                        <td><strong>递归滚动</strong></td>
                                        <td>每次将整篇大纲从头重写融合，前缀缓存整体击穿重算</td>
                                        <td><span class="wg-rating wg-rating-low">较弱</span></td>
                                        <td>希望总结篇幅始终紧凑、不敏感于缓存命中</td>
                                    </tr>
                                </tbody>
                            </table>
                        </div>
                        <p class="wg-cache-tip">
                            <strong>避坑提示：</strong>开启自动总结时，将「发送消息数量限制」设得略大于 <code>总结步长 + 保留楼层</code>（例如每 20 楼总结、保留 10 楼，则限制设 30~36），可避免每轮滑窗顶掉最老楼层导致对话段缓存频繁失效。
                        </p>
                    </div>
                </div>
            </div>
        </div>
    `;

    // 悬停暂停轮播，避免用户阅读到一半自动切走
    const tipsBox = root.querySelector('.wg-tips-box');
    if (tipsBox) {
        tipsBox.addEventListener('mouseenter', () => { isTipPaused = true; });
        tipsBox.addEventListener('mouseleave', () => { isTipPaused = false; });
    }

    // 统一事件委托处理所有交互动作
    root.addEventListener('click', (e) => {
        const dotBtn = e.target.closest('[data-wg-tip-index]');
        if (dotBtn) {
            const idx = parseInt(dotBtn.dataset.wgTipIndex, 10);
            if (!isNaN(idx)) renderActiveTip(root, idx);
            return;
        }

        const actionBtn = e.target.closest('[data-wg-action]');
        if (!actionBtn) return;

        const action = actionBtn.dataset.wgAction;
        switch (action) {
            case 'toggle-compact': {
                const nextCompact = !root.classList.contains('is-compact');
                root.classList.toggle('is-compact', nextCompact);
                writeBoolPref(COMPACT_STORAGE_KEY, nextCompact);
                const iconEl = actionBtn.querySelector('.wg-compact-icon');
                const labelEl = actionBtn.querySelector('.wg-compact-label');
                if (iconEl) iconEl.innerHTML = nextCompact ? ICONS.maximize : ICONS.minimize;
                if (labelEl) labelEl.textContent = nextCompact ? '展开指南' : '精简模式';
                actionBtn.title = nextCompact ? '展开完整引导卡片' : '收起为精简提示条';
                break;
            }
            case 'open-reasoning':
                // 阻止原始点击事件继续冒泡到 document，避免触发 reasoning-effort-manager 的外部点击关闭逻辑
                e.stopPropagation();
                if (dom.reasoningEffortSelector) dom.reasoningEffortSelector.click();
                break;
            case 'open-persona': {
                const btn = document.getElementById('manage-personas-btn');
                if (btn) btn.click();
                break;
            }
            case 'open-worldbook': {
                const btn = document.getElementById('manage-worldbook-btn');
                if (btn) btn.click();
                break;
            }
            case 'open-hide-summary': {
                const btn = document.getElementById('hide-summary-btn');
                if (btn) btn.click();
                break;
            }
            case 'open-token-preview': {
                const btn = document.getElementById('session-token-badge');
                if (btn) btn.click();
                break;
            }
            case 'set-effort': {
                const effort = actionBtn.dataset.effort || '';
                const label = actionBtn.dataset.label || '自定义思考';
                applyThinkingTier(effort, label);
                break;
            }
            case 'apply-preset': {
                const preset = actionBtn.dataset.preset;
                applySummaryPreset(preset);
                break;
            }
            case 'prev-tip':
                renderActiveTip(root, currentTipIndex - 1);
                break;
            case 'next-tip':
                renderActiveTip(root, currentTipIndex + 1);
                break;
            case 'toggle-all-tips': {
                isAllTipsExpanded = !isAllTipsExpanded;
                const carouselBody = root.querySelector('.wg-tip-carousel-body');
                const allList = root.querySelector('.wg-all-tips-list');
                if (carouselBody) carouselBody.classList.toggle('wg-hidden', isAllTipsExpanded);
                if (allList) allList.classList.toggle('wg-hidden', !isAllTipsExpanded);
                actionBtn.textContent = isAllTipsExpanded ? '收起轮播' : '展开全部';
                break;
            }
            case 'toggle-cache': {
                const cacheCard = root.querySelector('.wg-cache-card');
                if (!cacheCard) break;
                const nextOpen = !cacheCard.classList.contains('is-open');
                cacheCard.classList.toggle('is-open', nextOpen);
                actionBtn.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
                writeBoolPref(CACHE_EXPAND_STORAGE_KEY, nextOpen);
                break;
            }
            default:
                break;
        }
    });

    container.innerHTML = '';
    container.appendChild(root);
    activeContainerRef = root;

    // 填充实时状态与当前轮播条目，并启动自动轮播
    refreshWelcomeGuideState();
    renderActiveTip(root, currentTipIndex);
    startTipRotation(root);
}

// 挂载全局轻量刷新钩子，供模型/思考等级/隐藏总结等模块无循环依赖地同步空会话状态
if (typeof window !== 'undefined') {
    window.refreshWelcomeGuideState = refreshWelcomeGuideState;
}
