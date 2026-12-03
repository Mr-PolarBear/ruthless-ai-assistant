/**
 * @file immersive-mode.js
 * @description 多风格沉浸阅读模式管理器与右侧轻量选择浮层
 *
 * — 为什么这么写 —
 * 1. 配置驱动架构：将所有沉浸风格收口到 IMMERSIVE_STYLE_PRESETS 注册表，后续扩展新风格只需新增配置项与对应 CSS 皮肤；
 * 2. 纯 CSS 级联 + 外侧头像槽位（Plan B）：通过同步 body.immersive-mode 与 body[data-immersive-style]，
 *    瞬间对上千楼历史消息及流式新消息切换皮肤，零 DOM 遍历重排开销；
 * 3. 平滑向下兼容：自动识别旧版布尔键名 ruthless_immersive_mode_enabled，无缝迁移至新风格键名 ruthless_immersive_style；
 * 4. 轻量浮层互斥：紧邻右侧按钮弹出风格浮层，打开时自动关闭楼层跳转面板，点击外部或按 Esc 键自动收起。
 */

import { dom } from '../dom.js?v=temp';
import { notify } from '../ui-updater.js?v=temp';

/**
 * 沉浸风格注册表（可扩展）
 * - id: 唯一标识，写入 body[data-immersive-style]
 * - name: 展示名称
 * - desc: 简短风格特征说明
 * - showAvatarDots: 预览微缩图是否渲染外侧头像小圆点/方点
 */
export const IMMERSIVE_STYLE_PRESETS = [
    {
        id: 'off',
        name: '标准工作台',
        desc: '关闭沉浸，显示完整操作栏与信息',
        showAvatarDots: false
    },
    {
        id: 'classic',
        name: '极简纯享',
        desc: '去头去尾纯正文，保留当前主题色',
        showAvatarDots: false
    },
    {
        id: 'wechat',
        name: '微信风格',
        desc: '方圆角外侧头像 + 绿白尖角气泡',
        showAvatarDots: true
    },
    {
        id: 'qq',
        name: 'QQ 风格',
        desc: '圆形外侧头像 + 经典蓝白轻盈气泡',
        showAvatarDots: true
    },
    {
        id: 'imessage',
        name: 'iOS 短信风',
        desc: '苹果蓝胶囊气泡 + 纯净毛玻璃界面',
        showAvatarDots: false
    },
    {
        id: 'novel',
        name: '小说阅读风',
        desc: '居中书页流 + 护眼纸色，适合长篇推演',
        showAvatarDots: false
    }
];

/** 合法风格 ID 集合，用于防御 localStorage 脏数据 */
const VALID_STYLE_IDS = new Set(IMMERSIVE_STYLE_PRESETS.map(item => item.id));

class ImmersiveModeManager {
    constructor() {
        /** @type {string} 当前激活的沉浸风格 ID ('off' 表示关闭) */
        this.currentStyle = 'off';
        /** @type {boolean} 兼容旧外部只读字段：是否处于任意沉浸模式 */
        this.isEnabled = false;
        /** @type {boolean} 风格选择浮层是否打开 */
        this.isPanelOpen = false;
        /** @type {HTMLElement|null} 沉浸模式按钮 */
        this.btn = null;
        /** @type {HTMLElement|null} 风格选择浮层容器 */
        this.panel = null;
        /** @type {HTMLElement|null} 沉浸输入区低频控件展开/收起按钮 */
        this.inputToggleBtn = null;
        /** @type {boolean} 沉浸输入区低频控件是否已手动展开 */
        this.isInputExpanded = false;
        /** @type {boolean} 是否已初始化 */
        this._initialized = false;
        /** @type {string} 新版风格持久化存储 Key */
        this.STYLE_STORAGE_KEY = 'ruthless_immersive_style';
        /** @type {string} 旧版开关存储 Key（用于平滑迁移） */
        this.LEGACY_STORAGE_KEY = 'ruthless_immersive_mode_enabled';
        /** @type {Function|null} 外部点击关闭句柄 */
        this._outsideClickHandler = null;
        /** @type {Function|null} ESC 按键关闭句柄 */
        this._escKeyHandler = null;
    }

    /**
     * 初始化沉浸阅读模式与风格选择浮层
     */
    init() {
        if (this._initialized) return;
        this.btn = dom.immersiveModeBtn || document.getElementById('immersive-mode-btn');
        this.panel = dom.immersiveStylePanel || document.getElementById('immersive-style-panel');
        this.inputToggleBtn = document.getElementById('immersive-input-toggle-btn');

        // 1. 读取用户历史风格偏好（兼容旧版布尔值迁移）
        this.currentStyle = this._loadSavedStyle();

        // 2. 构建按钮旁轻量浮层 DOM
        this._renderPanel();

        // 3. 静默应用初始状态（首屏不弹 Toast 打扰用户）
        this.applyState(false);

        // 4. 绑定按钮点击：切换风格选择浮层
        if (this.btn) {
            this.btn.onclick = (e) => {
                if (e) {
                    e.preventDefault();
                    e.stopPropagation();
                }
                this.togglePanel();
            };
        }

        // 4.1 绑定沉浸输入区低频控件（API/模型/数据库）展开/收起按钮
        if (this.inputToggleBtn) {
            this.inputToggleBtn.addEventListener('click', (e) => {
                if (e) e.preventDefault();
                this.toggleInputControls();
            });
        }

        // 5. 绑定点击外部与 ESC 自动关闭浮层
        this._outsideClickHandler = (e) => {
            if (!this.isPanelOpen) return;
            const target = e.target;
            if (this.panel && this.panel.contains(target)) return;
            if (this.btn && this.btn.contains(target)) return;
            this.closePanel();
        };
        document.addEventListener('click', this._outsideClickHandler);

        this._escKeyHandler = (e) => {
            if (e.key === 'Escape' && this.isPanelOpen) {
                this.closePanel();
            }
        };
        document.addEventListener('keydown', this._escKeyHandler);

        // 挂载全局引用，方便楼层跳转面板等组件做松耦合互斥关闭
        window.immersiveModeManager = this;
        this._initialized = true;
    }

    /**
     * 读取持久化风格（含旧版布尔开关平滑迁移）
     * @returns {string} 合法风格 ID
     * @private
     */
    _loadSavedStyle() {
        try {
            const savedStyle = localStorage.getItem(this.STYLE_STORAGE_KEY);
            if (savedStyle && VALID_STYLE_IDS.has(savedStyle)) {
                return savedStyle;
            }
            // 向下兼容：老版本用户曾开启沉浸模式，迁移为 'classic' 极简纯享
            const legacyEnabled = localStorage.getItem(this.LEGACY_STORAGE_KEY);
            if (legacyEnabled === 'true') {
                localStorage.setItem(this.STYLE_STORAGE_KEY, 'classic');
                return 'classic';
            }
        } catch (e) {
            console.warn('[ImmersiveMode] 读取 localStorage 失败:', e);
        }
        return 'off';
    }

    /**
     * 构建轻量风格选择浮层内容（严格使用 Lucide 风格 SVG 图标）
     * @private
     */
    _renderPanel() {
        if (!this.panel) return;

        // 清空并安全重建 DOM，避免重复拼接
        this.panel.innerHTML = '';

        // 浮层标题栏
        const header = document.createElement('div');
        header.className = 'immersive-panel-header';

        const title = document.createElement('span');
        title.className = 'immersive-panel-title';
        title.innerHTML = `
            <svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none"
                stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="13.5" cy="6.5" r=".5" fill="currentColor"></circle>
                <circle cx="17.5" cy="10.5" r=".5" fill="currentColor"></circle>
                <circle cx="8.5" cy="7.5" r=".5" fill="currentColor"></circle>
                <circle cx="6.5" cy="12.5" r=".5" fill="currentColor"></circle>
                <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z"></path>
            </svg>
            <span>沉浸阅读风格</span>
        `;

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'immersive-panel-close';
        closeBtn.title = '关闭';
        closeBtn.setAttribute('aria-label', '关闭风格选择面板');
        closeBtn.innerHTML = `
            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none"
                stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <line x1="18" y1="6" x2="6" y2="18"></line>
                <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
        `;
        closeBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.closePanel();
        });

        header.append(title, closeBtn);

        // 风格选项列表
        const list = document.createElement('div');
        list.className = 'immersive-style-list';

        IMMERSIVE_STYLE_PRESETS.forEach((preset) => {
            const itemBtn = document.createElement('button');
            itemBtn.type = 'button';
            itemBtn.className = 'immersive-style-item';
            itemBtn.dataset.styleId = preset.id;

            // 迷你视觉缩略图：一眼分辨气泡配色与头像排布
            const preview = document.createElement('span');
            preview.className = 'immersive-style-preview';
            preview.dataset.preview = preset.id;
            preview.setAttribute('aria-hidden', 'true');

            const aiRow = document.createElement('span');
            aiRow.className = 'immersive-preview-row ai';
            if (preset.showAvatarDots) {
                const aiDot = document.createElement('span');
                aiDot.className = 'immersive-preview-dot';
                aiRow.appendChild(aiDot);
            }
            const aiBar = document.createElement('span');
            aiBar.className = 'immersive-preview-bar ai';
            aiRow.appendChild(aiBar);

            const userRow = document.createElement('span');
            userRow.className = 'immersive-preview-row user';
            const userBar = document.createElement('span');
            userBar.className = 'immersive-preview-bar user';
            userRow.appendChild(userBar);
            if (preset.showAvatarDots) {
                const userDot = document.createElement('span');
                userDot.className = 'immersive-preview-dot';
                userRow.appendChild(userDot);
            }

            preview.append(aiRow, userRow);

            // 文本说明区（使用 textContent 防 XSS）
            const meta = document.createElement('span');
            meta.className = 'immersive-style-meta';
            const nameEl = document.createElement('span');
            nameEl.className = 'immersive-style-name';
            nameEl.textContent = preset.name;
            const descEl = document.createElement('span');
            descEl.className = 'immersive-style-desc';
            descEl.textContent = preset.desc;
            meta.append(nameEl, descEl);

            // 选中勾选图标
            const checkEl = document.createElement('span');
            checkEl.className = 'immersive-style-check';
            checkEl.innerHTML = `
                <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none"
                    stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="20 6 9 17 4 12"></polyline>
                </svg>
            `;

            itemBtn.append(preview, meta, checkEl);
            itemBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.setStyle(preset.id, true);
                this.closePanel();
            });

            list.appendChild(itemBtn);
        });

        this.panel.append(header, list);
    }

    /**
     * 切换风格选择浮层显隐
     */
    togglePanel() {
        if (this.isPanelOpen) {
            this.closePanel();
        } else {
            this.openPanel();
        }
    }

    /**
     * 打开风格选择浮层（自动关闭相邻的楼层跳转面板防重叠）
     */
    openPanel() {
        if (!this.panel) {
            this.panel = document.getElementById('immersive-style-panel');
            if (this.panel && !this.panel.children.length) {
                this._renderPanel();
            }
        }
        if (!this.panel) return;

        // 互斥关闭楼层跳转浮层
        if (window.floorJumpManager && typeof window.floorJumpManager.close === 'function') {
            window.floorJumpManager.close();
        }

        this._syncPanelActiveItem();
        this.panel.style.display = 'flex';
        // 触发重绘以保证入场过渡动画流畅
        void this.panel.offsetWidth;
        this.panel.classList.add('active');
        this.isPanelOpen = true;
        if (this.btn) {
            this.btn.classList.add('panel-open');
        }
    }

    /**
     * 关闭风格选择浮层
     */
    closePanel() {
        if (!this.panel) return;
        this.panel.classList.remove('active');
        this.panel.style.display = 'none';
        this.isPanelOpen = false;
        if (this.btn) {
            this.btn.classList.remove('panel-open');
        }
    }

    /**
     * 设置指定沉浸风格并持久化
     * @param {string} styleId - 风格 ID
     * @param {boolean} [showToast=true] - 是否弹出提示
     */
    setStyle(styleId, showToast = true) {
        const nextStyle = VALID_STYLE_IDS.has(styleId) ? styleId : 'off';
        const changed = nextStyle !== this.currentStyle;
        this.currentStyle = nextStyle;

        try {
            localStorage.setItem(this.STYLE_STORAGE_KEY, nextStyle);
            // 同步更新旧版键名，避免降级回滚时状态错乱
            localStorage.setItem(this.LEGACY_STORAGE_KEY, String(nextStyle !== 'off'));
        } catch (e) {
            console.warn('[ImmersiveMode] 写入 localStorage 失败:', e);
        }

        this.applyState(showToast && changed);
    }

    /**
     * 展开或收起沉浸模式下底部输入区的低频控件（API/模型下拉框、数据库按钮）
     */
    toggleInputControls() {
        this.isInputExpanded = !this.isInputExpanded;
        this._syncInputToggleState();
    }

    /**
     * 同步底部输入区折叠/展开的 DOM 类名与无障碍提示
     * @private
     */
    _syncInputToggleState() {
        const expanded = this.isEnabled && this.isInputExpanded;
        document.body.classList.toggle('immersive-input-expanded', expanded);
        if (this.inputToggleBtn) {
            this.inputToggleBtn.classList.toggle('expanded', expanded);
            this.inputToggleBtn.setAttribute('aria-expanded', String(expanded));
            this.inputToggleBtn.title = expanded ? '收起模型与 API 选项' : '展开模型与 API 选项';
        }
    }

    /**
     * 兼容旧版直接 toggle 调用：关闭与极简模式互切
     */
    toggle() {
        this.setStyle(this.isEnabled ? 'off' : 'classic', true);
    }

    /**
     * 同步浮层内选项的激活高亮状态
     * @private
     */
    _syncPanelActiveItem() {
        if (!this.panel) return;
        this.panel.querySelectorAll('.immersive-style-item').forEach((el) => {
            const isActive = el.dataset.styleId === this.currentStyle;
            el.classList.toggle('active', isActive);
            el.setAttribute('aria-pressed', String(isActive));
        });
    }

    /**
     * 将当前风格状态应用到 document.body、按钮提示与浮层状态
     * @param {boolean} [showToast=false] - 是否显示 Toast 提示
     */
    applyState(showToast = false) {
        const activePreset = IMMERSIVE_STYLE_PRESETS.find(item => item.id === this.currentStyle)
            || IMMERSIVE_STYLE_PRESETS[0];

        this.isEnabled = activePreset.id !== 'off';

        // 1. 挂载基础脱水类与具体皮肤标识
        document.body.classList.toggle('immersive-mode', this.isEnabled);
        if (this.isEnabled) {
            document.body.setAttribute('data-immersive-style', activePreset.id);
        } else {
            document.body.removeAttribute('data-immersive-style');
            // 退出沉浸模式时复位输入区展开态，避免下次进入残留展开状态
            this.isInputExpanded = false;
        }
        this._syncInputToggleState();

        // 2. 更新按钮高亮状态与悬停文案
        if (this.btn) {
            this.btn.classList.toggle('active', this.isEnabled);
            this.btn.title = this.isEnabled
                ? `沉浸风格：${activePreset.name}（点击切换）`
                : '选择沉浸阅读风格';
        }

        // 3. 同步浮层选项高亮
        this._syncPanelActiveItem();

        // 4. 用户主动切换时弹出精简反馈
        if (showToast) {
            if (this.isEnabled) {
                notify.info(`已切换沉浸风格：${activePreset.name}`);
            } else {
                notify.info('已恢复标准工作台模式');
            }
        }
    }
}

export const immersiveModeManager = new ImmersiveModeManager();

/**
 * 外部便捷方法：关闭沉浸风格浮层
 */
export function closeImmersiveStylePanel() {
    immersiveModeManager.closePanel();
}
