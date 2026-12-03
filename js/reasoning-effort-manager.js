/**
 * @file reasoning-effort-manager.js
 * @description 管理输入栏「模型与思考等级」唯一胶囊按钮、三联配置浮层面板（API / 模型 / 思考等级与协议）、
 *              会话级记忆持久化以及多协议请求体映射。
 *
 * — 为什么这么写 —
 * 1. 输入栏将原先的 API、模型、思考等级三个控件合三为一成单个紧凑胶囊，默认展示「最终模型(超长省略号) · 思考等级」，
 *    大幅节省桌面与移动端输入区空间。
 * 2. 原生 #api-selector 与 #model-selector 静态驻留在三联浮层中，只动态重绘 #reasoning-popover-dynamic 子容器，
 *    100% 复用全项目已有的 API/模型事件与拉取逻辑，不会因 innerHTML 重建丢失事件或状态。
 * 3. 三联浮层严格采用「仅点击右上角关闭按钮才关闭」策略，连续切换 API、选模型、切协议、选思考等级全程不断层。
 * 4. 快捷切换协议保存到会话与端点的独立字段（reasoningProtocol），不强行开启 endpoint.modelParams，
 *    避免误覆盖用户原本沿用全局设置的 temperature / top_p 等参数。
 */

import { state } from './state.js?v=temp';
import { dom } from './dom.js?v=temp';
import { saveConversation } from './db.js?v=temp';
import { saveToLocalStorage } from './utils.js?v=temp';
import { notify } from './ui-updater.js?v=temp';

/**
 * 默认思考参数协议
 */
export const DEFAULT_REASONING_PROTOCOL = 'reasoning_effort';

/**
 * Token 预算模式下各档位对应的默认 budget_tokens
 */
const THINKING_BUDGET_MAP = {
    low: 2048,
    medium: 8192,
    high: 24576
};

/**
 * 全部支持的思考参数协议定义与各协议允许的档位清单
 */
export const REASONING_PROTOCOLS = [
    {
        id: 'reasoning_effort',
        name: 'OpenAI 标准',
        shortName: '标准',
        hint: 'reasoning_effort (none~high)',
        efforts: [
            { value: '', label: '默认', shortLabel: '默认' },
            { value: 'none', label: '关闭', shortLabel: '关' },
            { value: 'low', label: '低', shortLabel: '低' },
            { value: 'medium', label: '中', shortLabel: '中' },
            { value: 'high', label: '高', shortLabel: '高' }
        ]
    },
    {
        id: 'reasoning_effort_ext',
        name: 'OpenAI 扩展',
        shortName: '扩展',
        hint: 'reasoning_effort (off~max)',
        efforts: [
            { value: '', label: '默认', shortLabel: '默认' },
            { value: 'off', label: '关闭 (off)', shortLabel: '关' },
            { value: 'low', label: '低', shortLabel: '低' },
            { value: 'medium', label: '中', shortLabel: '中' },
            { value: 'high', label: '高', shortLabel: '高' },
            { value: 'xhigh', label: '超高 (xhigh)', shortLabel: '超高' },
            { value: 'max', label: '最大 (max)', shortLabel: '最大' }
        ]
    },
    {
        id: 'enable_thinking',
        name: '布尔开关',
        shortName: '布尔',
        hint: 'enable_thinking (Qwen3/DashScope)',
        efforts: [
            { value: '', label: '默认', shortLabel: '默认' },
            { value: 'none', label: '关闭', shortLabel: '关' },
            { value: 'enabled', label: '开启', shortLabel: '开' }
        ]
    },
    {
        id: 'thinking_type',
        name: '对象开关',
        shortName: '对象',
        hint: 'thinking.type (智谱/火山/DeepSeek)',
        efforts: [
            { value: '', label: '默认', shortLabel: '默认' },
            { value: 'none', label: '关闭', shortLabel: '关' },
            { value: 'enabled', label: '开启', shortLabel: '开' }
        ]
    },
    {
        id: 'thinking_budget',
        name: 'Token 预算',
        shortName: '预算',
        hint: 'thinking.budget_tokens (Claude)',
        efforts: [
            { value: '', label: '默认', shortLabel: '默认' },
            { value: 'none', label: '关闭', shortLabel: '关' },
            { value: 'low', label: '低 (2K)', shortLabel: '低' },
            { value: 'medium', label: '中 (8K)', shortLabel: '中' },
            { value: 'high', label: '高 (24K)', shortLabel: '高' }
        ]
    },
    {
        id: 'ollama_think',
        name: 'Ollama 原生',
        shortName: 'Ollama',
        hint: 'think (false / low~high)',
        efforts: [
            { value: '', label: '默认', shortLabel: '默认' },
            { value: 'none', label: '关闭', shortLabel: '关' },
            { value: 'low', label: '低', shortLabel: '低' },
            { value: 'medium', label: '中', shortLabel: '中' },
            { value: 'high', label: '高', shortLabel: '高' }
        ]
    }
];

const PROTOCOL_MAP = new Map(REASONING_PROTOCOLS.map(p => [p.id, p]));
const VALID_EFFORTS = new Set(['', 'none', 'off', 'enabled', 'low', 'medium', 'high', 'xhigh', 'max']);

// 模块内部状态
let currentEffort = '';
let currentProtocol = DEFAULT_REASONING_PROTOCOL;
let isReasoningSupported = true;
let isPopoverOpen = false;
let resizeBound = false;

/**
 * 获取协议配置对象（兜底返回默认协议）
 * @param {string} [protocol] - 协议 ID
 * @returns {Object} 协议定义对象
 */
export function getProtocolConfig(protocol) {
    return PROTOCOL_MAP.get(protocol) || PROTOCOL_MAP.get(DEFAULT_REASONING_PROTOCOL);
}

/**
 * 规范化思考等级值，过滤非法输入
 * @param {string|null|undefined} effort - 原始思考等级
 * @returns {string} 合法等级字符串
 */
export function normalizeReasoningEffort(effort) {
    if (typeof effort !== 'string') return '';
    const trimmed = effort.trim().toLowerCase();
    return VALID_EFFORTS.has(trimmed) ? trimmed : '';
}

/**
 * 将某个思考等级平滑适配到目标协议支持的合法档位
 * 例如：从 "none" 切换到 OpenAI 扩展协议时自动转为 "off"；从 "max" 切回 OpenAI 标准时降级为 "high"
 * @param {string} effort - 原思考等级
 * @param {string} protocol - 目标协议 ID
 * @returns {string} 目标协议下的合法档位
 */
export function coerceEffortForProtocol(effort, protocol) {
    const normalized = normalizeReasoningEffort(effort);
    if (!normalized) return '';

    const config = getProtocolConfig(protocol);
    const allowedValues = new Set(config.efforts.map(e => e.value));
    if (allowedValues.has(normalized)) return normalized;

    if (normalized === 'none' || normalized === 'off') {
        return allowedValues.has('off') ? 'off' : (allowedValues.has('none') ? 'none' : '');
    }

    if (allowedValues.has('enabled')) {
        return 'enabled';
    }

    if (normalized === 'enabled') {
        return allowedValues.has('medium') ? 'medium' : '';
    }

    if ((normalized === 'xhigh' || normalized === 'max') && allowedValues.has('high')) {
        return 'high';
    }

    return '';
}

/**
 * 解析当前生效的思考参数协议
 * 优先级：会话内快捷切换记录 > 端点独立记录 > 端点自定义参数 > 默认协议
 * @param {Object|null} conv - 当前会话对象
 * @param {Object|null} apiEndpoint - 当前 API 端点对象
 * @returns {string} 生效的协议 ID
 */
export function resolveReasoningProtocol(conv = null, apiEndpoint = null) {
    const candidate = conv?.reasoningProtocol
        || apiEndpoint?.reasoningProtocol
        || apiEndpoint?.modelParams?.reasoningProtocol
        || DEFAULT_REASONING_PROTOCOL;
    return PROTOCOL_MAP.has(candidate) ? candidate : DEFAULT_REASONING_PROTOCOL;
}

/**
 * 读取当前界面选中的思考等级（用于新建会话时继承）
 * @returns {string} 当前选中的合法思考等级
 */
export function getSelectedReasoningEffort() {
    if (!isReasoningSupported) return '';
    return coerceEffortForProtocol(currentEffort, currentProtocol);
}

/**
 * 构建指定等级与协议下将写入请求体的参数片段（纯函数，兼作发包与 UI 预览）
 * @param {string} effort - 思考等级
 * @param {string} [protocol='reasoning_effort'] - 协议 ID
 * @returns {Object|null} 需要合并到请求体的键值对；默认不传时返回 null
 */
export function buildReasoningPayloadFragment(effort, protocol = DEFAULT_REASONING_PROTOCOL) {
    const mode = PROTOCOL_MAP.has(protocol) ? protocol : DEFAULT_REASONING_PROTOCOL;
    const coerced = coerceEffortForProtocol(effort, mode);
    if (!coerced) return null;

    const isOff = coerced === 'none' || coerced === 'off';

    switch (mode) {
        case 'reasoning_effort_ext':
            return { reasoning_effort: coerced };

        case 'enable_thinking':
            return { enable_thinking: !isOff };

        case 'thinking_type':
            return { thinking: { type: isOff ? 'disabled' : 'enabled' } };

        case 'thinking_budget':
            if (isOff) {
                return { thinking: { type: 'disabled' } };
            }
            return {
                thinking: {
                    type: 'enabled',
                    budget_tokens: THINKING_BUDGET_MAP[coerced] || THINKING_BUDGET_MAP.medium
                }
            };

        case 'ollama_think':
            return { think: isOff ? false : coerced };

        case 'reasoning_effort':
        default:
            return { reasoning_effort: coerced };
    }
}

/**
 * 将会话思考等级按指定协议写入请求体
 * @param {Object} body - 即将发送的 OpenAI 兼容请求体对象（原地写入）
 * @param {string} effort - 会话选中的思考等级
 * @param {string} [protocol='reasoning_effort'] - 生效的协议模式
 * @param {string} [selectedModel=''] - 当前请求实际使用的模型名（用于历史 reasoner 向下兼容）
 * @returns {Object} 修改后的请求体对象
 */
export function applyReasoningEffortToBody(body, effort, protocol = DEFAULT_REASONING_PROTOCOL, selectedModel = '') {
    if (!body || typeof body !== 'object') return body;

    const fragment = buildReasoningPayloadFragment(effort, protocol);

    if (!fragment) {
        if (typeof selectedModel === 'string' && selectedModel.includes('reasoner')) {
            body.reasoning = true;
        }
        return body;
    }

    Object.assign(body, fragment);
    return body;
}

/**
 * 解析当前活动会话与端点对象
 * @returns {{ conv: Object|null, apiEndpoint: Object|null, apiId: string|null }}
 */
function getActiveContext() {
    const conv = state.currentConversationId ? state.conversations[state.currentConversationId] : null;
    const apiId = conv?.apiEndpointId || dom.apiSelector?.value || null;
    const apiEndpoint = apiId ? (state.apiEndpoints[apiId] || window.API_PRESETS?.[apiId] || null) : null;
    return { conv, apiEndpoint, apiId };
}

/**
 * 解析当前最终生效的模型展示名
 * @param {Object|null} conv - 当前会话
 * @param {Object|null} apiEndpoint - 当前 API 端点
 * @returns {string} 用于胶囊展示的模型名
 */
function resolveDisplayModelName(conv, apiEndpoint) {
    if (apiEndpoint && apiEndpoint.type === 'sse') {
        return apiEndpoint.name || 'SSE 端点';
    }
    const selVal = dom.modelSelector?.value;
    if (selVal && !selVal.startsWith('__')) {
        return selVal;
    }
    return conv?.model || apiEndpoint?.model || apiEndpoint?.name || '未选模型';
}

/**
 * 刷新输入栏唯一胶囊按钮的展示（最终模型 + 思考等级 + 悬停完整详情）
 * 供模型切换、API 切换、会话切换与思考等级变更时统一调用
 */
export function refreshModelSummaryTrigger() {
    const btn = dom.reasoningEffortSelector;
    if (!btn) return;

    const { conv, apiEndpoint } = getActiveContext();
    const modelEl = btn.querySelector('.reasoning-btn-model');
    const sepEl = btn.querySelector('.reasoning-btn-sep');
    const labelEl = btn.querySelector('.reasoning-btn-label');

    const modelName = resolveDisplayModelName(conv, apiEndpoint);
    const protocolConfig = getProtocolConfig(currentProtocol);
    const effortItem = protocolConfig.efforts.find(e => e.value === currentEffort) || protocolConfig.efforts[0];

    const isActive = isReasoningSupported && !!currentEffort;
    btn.classList.toggle('is-active', isActive);
    btn.setAttribute('aria-expanded', isPopoverOpen ? 'true' : 'false');

    if (modelEl) {
        modelEl.textContent = modelName;
    }

    if (sepEl && labelEl) {
        if (!isReasoningSupported) {
            sepEl.style.display = 'none';
            labelEl.style.display = 'none';
        } else {
            sepEl.style.display = '';
            labelEl.style.display = '';
            labelEl.textContent = `思考:${effortItem.shortLabel}`;
        }
    }

    const apiName = apiEndpoint?.name || '未选择';
    if (!isReasoningSupported) {
        btn.title = `API：${apiName}\n模型：${modelName}\n思考等级：当前端点类型不支持`;
        return;
    }

    const fragment = buildReasoningPayloadFragment(currentEffort, currentProtocol);
    const preview = fragment ? JSON.stringify(fragment) : '不发送额外字段';
    btn.title = `API：${apiName}\n模型：${modelName}\n思考等级：${effortItem.label}（${protocolConfig.name}）\n请求参数：${preview}`;

    // 若当前停留在空会话引导页，同步刷新状态胶囊与档位高亮
    if (window.refreshWelcomeGuideState) {
        window.refreshWelcomeGuideState();
    }
}

/**
 * 同步当前会话与 API 端点状态到胶囊按钮与三联面板
 * @param {Object|null} conv - 当前活动会话对象
 * @param {Object|null} [apiEndpoint=null] - 当前 API 端点对象
 */
export function syncReasoningEffortSelector(conv = null, apiEndpoint = null) {
    const resolvedApi = apiEndpoint
        || (conv?.apiEndpointId && (state.apiEndpoints[conv.apiEndpointId] || window.API_PRESETS?.[conv.apiEndpointId]))
        || (dom.apiSelector?.value && (state.apiEndpoints[dom.apiSelector.value] || window.API_PRESETS?.[dom.apiSelector.value]))
        || null;

    // 仅 OpenAI 兼容且非 Omni 裸包端点允许配置思考等级；但胶囊按钮始终保持可点，确保可随时切回其他 API
    isReasoningSupported = !resolvedApi || (resolvedApi.type === 'openai-compatible' && !resolvedApi.isOmniModel);

    if (!isReasoningSupported) {
        currentEffort = '';
        currentProtocol = DEFAULT_REASONING_PROTOCOL;
    } else {
        currentProtocol = resolveReasoningProtocol(conv, resolvedApi);
        currentEffort = conv ? coerceEffortForProtocol(conv.reasoningEffort, currentProtocol) : '';
    }

    refreshModelSummaryTrigger();

    if (isPopoverOpen) {
        renderDynamicReasoningSection();
        positionPopover();
    }
}

/**
 * 渲染三联面板中的第 3 联（思考等级 + 协议快捷切换 + 发包预览）
 * 仅更新 #reasoning-popover-dynamic，不触碰静态驻留的 #api-selector 与 #model-selector
 */
function renderDynamicReasoningSection() {
    const dynamicEl = document.getElementById('reasoning-popover-dynamic');
    const badgeEl = document.getElementById('reasoning-popover-badge');
    if (!dynamicEl) return;

    const protocolConfig = getProtocolConfig(currentProtocol);

    if (badgeEl) {
        badgeEl.textContent = isReasoningSupported ? protocolConfig.shortName : '不支持思考';
    }

    if (!isReasoningSupported) {
        dynamicEl.innerHTML = `
            <div class="reasoning-unsupported-tip">
                当前 API 端点类型（SSE 或 Omni 裸包）不支持思考等级参数配置，可在上方切换其他 OpenAI 兼容端点。
            </div>
        `;
        return;
    }

    const fragment = buildReasoningPayloadFragment(currentEffort, currentProtocol);
    const previewText = fragment ? JSON.stringify(fragment) : '默认（不发送额外参数）';

    const effortButtonsHtml = protocolConfig.efforts.map(item => {
        const activeClass = item.value === currentEffort ? ' is-selected' : '';
        return `<button type="button" class="reasoning-chip${activeClass}" data-action="effort" data-value="${item.value}">${item.label}</button>`;
    }).join('');

    const protocolButtonsHtml = REASONING_PROTOCOLS.map(p => {
        const activeClass = p.id === currentProtocol ? ' is-selected' : '';
        return `
            <button type="button" class="reasoning-protocol-item${activeClass}" data-action="protocol" data-value="${p.id}" title="${p.hint}">
                <span class="reasoning-protocol-name">${p.name}</span>
                <span class="reasoning-protocol-hint">${p.hint}</span>
            </button>
        `;
    }).join('');

    dynamicEl.innerHTML = `
        <div class="reasoning-popover-section-title">思考等级（跟随当前会话记忆）</div>
        <div class="reasoning-effort-grid">
            ${effortButtonsHtml}
        </div>
        <div class="reasoning-popover-divider"></div>
        <div class="reasoning-popover-section-title">快捷切换参数协议</div>
        <div class="reasoning-protocol-list">
            ${protocolButtonsHtml}
        </div>
        <div class="reasoning-popover-preview" title="实际将合并到请求体中的参数">
            <span class="reasoning-preview-label">发包预览</span>
            <code class="reasoning-preview-code">${previewText}</code>
        </div>
    `;
}

/**
 * 计算并将三联浮层定位到胶囊按钮上方，自动防止左右/顶部超出视口
 */
function positionPopover() {
    const btn = dom.reasoningEffortSelector;
    const popoverEl = document.getElementById('reasoning-effort-popover');
    if (!btn || !popoverEl) return;

    const btnRect = btn.getBoundingClientRect();
    const popRect = popoverEl.getBoundingClientRect();
    const margin = 8;

    let left = btnRect.left;
    if (left + popRect.width > window.innerWidth - margin) {
        left = window.innerWidth - popRect.width - margin;
    }
    if (left < margin) {
        left = margin;
    }

    let top = btnRect.top - popRect.height - margin;
    if (top < margin) {
        top = Math.min(btnRect.bottom + margin, window.innerHeight - popRect.height - margin);
    }

    popoverEl.style.left = `${Math.round(left)}px`;
    popoverEl.style.top = `${Math.round(Math.max(margin, top))}px`;
}

/**
 * 打开三联配置浮层
 */
function openPopover() {
    const popoverEl = document.getElementById('reasoning-effort-popover');
    if (!popoverEl) return;

    renderDynamicReasoningSection();
    popoverEl.classList.add('visible');
    isPopoverOpen = true;
    if (dom.reasoningEffortSelector) {
        dom.reasoningEffortSelector.setAttribute('aria-expanded', 'true');
    }
    positionPopover();
}

/**
 * 关闭三联配置浮层（仅由右上角关闭按钮调用）
 */
export function closePopover() {
    if (!isPopoverOpen) return;
    isPopoverOpen = false;
    const popoverEl = document.getElementById('reasoning-effort-popover');
    if (popoverEl) {
        popoverEl.classList.remove('visible');
    }
    if (dom.reasoningEffortSelector) {
        dom.reasoningEffortSelector.setAttribute('aria-expanded', 'false');
    }
}

/**
 * 处理第 3 联（思考等级 / 协议快捷切换）点击事件
 * 选择后保持面板展开，只有点击右上角关闭按钮才真正关闭
 * @param {MouseEvent} e - 点击事件
 */
async function handleDynamicSectionClick(e) {
    e.stopPropagation();

    const targetBtn = e.target.closest('button[data-action]');
    if (!targetBtn || !isReasoningSupported) return;

    const action = targetBtn.dataset.action;
    const value = targetBtn.dataset.value || '';
    const { conv, apiId } = getActiveContext();

    if (action === 'effort') {
        currentEffort = coerceEffortForProtocol(value, currentProtocol);

        if (conv) {
            conv.reasoningEffort = currentEffort;
            await saveConversation(conv.id, conv);
            saveToLocalStorage();
        }

        refreshModelSummaryTrigger();
        renderDynamicReasoningSection();
        positionPopover();

        const protocolConfig = getProtocolConfig(currentProtocol);
        const item = protocolConfig.efforts.find(i => i.value === currentEffort);
        notify.success(
            currentEffort ? `当前会话思考等级：${item ? item.label : currentEffort}` : '当前会话思考等级已恢复默认（不传参）',
            1600
        );
        return;
    }

    if (action === 'protocol') {
        if (!PROTOCOL_MAP.has(value)) return;
        currentProtocol = value;
        currentEffort = coerceEffortForProtocol(currentEffort, currentProtocol);

        if (conv) {
            conv.reasoningProtocol = currentProtocol;
            conv.reasoningEffort = currentEffort;
            await saveConversation(conv.id, conv);
        }

        if (apiId && state.apiEndpoints[apiId]) {
            state.apiEndpoints[apiId].reasoningProtocol = currentProtocol;
            if (state.apiEndpoints[apiId].modelParams) {
                state.apiEndpoints[apiId].modelParams.reasoningProtocol = currentProtocol;
            }
        }

        saveToLocalStorage();
        refreshModelSummaryTrigger();
        renderDynamicReasoningSection();
        positionPopover();

        const protocolConfig = getProtocolConfig(currentProtocol);
        notify.success(`已切换思考协议：${protocolConfig.name}`, 1800);
    }
}

/**
 * 初始化统一胶囊按钮、三联浮层关闭按钮及联动监听
 */
export function initReasoningEffortEvents() {
    const btn = dom.reasoningEffortSelector;
    const popoverEl = document.getElementById('reasoning-effort-popover');
    const closeBtn = document.getElementById('reasoning-popover-close-btn');
    const dynamicEl = document.getElementById('reasoning-popover-dynamic');

    // 点击底部胶囊打开或收起三联面板
    if (btn) {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (isPopoverOpen) {
                closePopover();
            } else {
                openPopover();
            }
        });
    }

    // 面板内部任意点击阻止冒泡到 document，防止 innerHTML 重绘或切换选项时误触外部点击关闭
    if (popoverEl) {
        popoverEl.addEventListener('click', (e) => {
            e.stopPropagation();
        });
    }

    if (closeBtn) {
        closeBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            closePopover();
        });
    }

    if (dynamicEl) {
        dynamicEl.addEventListener('click', handleDynamicSectionClick);
    }

    // 监听 API / 模型下拉框变更，确保底部胶囊摘要实时同步
    if (dom.apiSelector) {
        dom.apiSelector.addEventListener('change', () => {
            setTimeout(() => refreshModelSummaryTrigger(), 0);
        });
    }
    if (dom.modelSelector) {
        dom.modelSelector.addEventListener('change', () => {
            setTimeout(() => refreshModelSummaryTrigger(), 0);
        });
    }

    if (!resizeBound) {
        resizeBound = true;

        // 点击弹窗外部区域时关闭三联面板（排除触发按钮与「手动输入模型」等二级模态框）
        document.addEventListener('click', (e) => {
            if (!isPopoverOpen) return;
            const currentPopover = document.getElementById('reasoning-effort-popover');
            if (currentPopover && currentPopover.contains(e.target)) return;
            if (dom.reasoningEffortSelector && dom.reasoningEffortSelector.contains(e.target)) return;
            if (e.target && e.target.closest && e.target.closest('.modal-overlay, .app-dialog-overlay')) return;
            closePopover();
        });

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && isPopoverOpen) {
                closePopover();
            }
        });

        window.addEventListener('resize', () => {
            if (isPopoverOpen) positionPopover();
        });
    }

    const { conv, apiEndpoint } = getActiveContext();
    syncReasoningEffortSelector(conv, apiEndpoint);
}
