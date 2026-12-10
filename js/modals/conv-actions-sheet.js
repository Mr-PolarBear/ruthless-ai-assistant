/**
 * @file conv-actions-sheet.js
 * @description 移动端会话管理底部抽屉面板 (Action Sheet)
 * 
 * 为什么这么写：
 * 1. 移动端触屏无 hover，原本桌面端排布的 6 个密集小按钮极易误触；
 * 2. 将会话条目整行作为纯粹的切换热区，管理操作收纳进专门的移动端底部 Action Sheet；
 * 3. 具备中文大字标签与图标，操作安全直观，彻底消除误删与误触风险；
 * 4. 深度复用原有会话操作接口，低耦合、高可维护。
 */

import { state } from '../state.js?v=temp';
import { 
    openConvTitleModal, 
    openExportConvModal, 
    openConversationAvatarModal 
} from '../modals.js?v=temp';
import { 
    handlePinConversation, 
    handleDuplicateConversation, 
    handleDeleteConversation 
} from '../chat-events.js?v=temp';

let sheetOverlay = null;
let currentActiveConvId = null;

/**
 * 浮层模式下的自动关闭监听：面板 fixed 定位不跟随滚动，
 * 列表滚动/窗口缩放时浮层会"漂"在原地，按桌面菜单惯例直接关闭。
 * 用同一函数引用便于解绑，capture 阶段捕获侧边栏列表等内部滚动。
 * 注意排除浮层自身的滚动：极端矮窗口下面板出现内部滚动条时，
 * 用户滚动操作项不该误触发关闭（capture 阶段 window 会先于面板收到事件）。
 */
const autoCloseOnViewportChange = (e) => {
    if (e && e.target && sheetOverlay && sheetOverlay.contains(e.target)) return;
    closeConvActionsSheet();
};

function bindPopoverAutoClose() {
    window.addEventListener('scroll', autoCloseOnViewportChange, true);
    window.addEventListener('resize', autoCloseOnViewportChange);
}

function unbindPopoverAutoClose() {
    window.removeEventListener('scroll', autoCloseOnViewportChange, true);
    window.removeEventListener('resize', autoCloseOnViewportChange);
}

/**
 * 初始化或获取单例面板元素
 * @returns {HTMLElement}
 */
function getOrCreateSheetOverlay() {
    if (sheetOverlay) return sheetOverlay;

    sheetOverlay = document.createElement('div');
    sheetOverlay.id = 'conv-actions-sheet-overlay';
    sheetOverlay.className = 'conv-actions-sheet-overlay';

    sheetOverlay.innerHTML = `
        <div class="conv-actions-sheet" role="dialog" aria-modal="true" aria-labelledby="conv-sheet-title">
            <div class="conv-actions-sheet-header">
                <div class="conv-actions-sheet-drag-handle"></div>
                <div class="conv-actions-sheet-title" id="conv-sheet-title">会话管理</div>
                <div class="conv-actions-sheet-subtitle">请选择要对该会话执行的操作</div>
            </div>
            <div class="conv-actions-sheet-body">
                <button type="button" class="conv-actions-sheet-item" data-action="pin">
                    <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="20" x2="12" y2="10"></line><polyline points="18 14 12 8 6 14"></polyline></svg>
                    <span class="action-text">置顶此对话</span>
                </button>
                <button type="button" class="conv-actions-sheet-item" data-action="rename">
                    <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"></path></svg>
                    <span>修改会话标题</span>
                </button>
                <button type="button" class="conv-actions-sheet-item" data-action="duplicate">
                    <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>
                    <span>复制生成副本</span>
                </button>
                <button type="button" class="conv-actions-sheet-item" data-action="avatar">
                    <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect><circle cx="8.5" cy="8.5" r="1.5"></circle><polyline points="21 15 16 10 5 21"></polyline></svg>
                    <span>设置会话头像</span>
                </button>
                <button type="button" class="conv-actions-sheet-item" data-action="export">
                    <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>
                    <span>导出会话记录</span>
                </button>
                <button type="button" class="conv-actions-sheet-item" data-action="sync">
                    <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></svg>
                    <span>云同步此会话 (E2EE)</span>
                </button>
                <button type="button" class="conv-actions-sheet-item danger" data-action="delete">
                    <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg>
                    <span>删除此会话</span>
                </button>
            </div>
            <button type="button" class="conv-actions-sheet-cancel">取消</button>
        </div>
    `;

    document.body.appendChild(sheetOverlay);

    // 绑定面板内部事件委托
    sheetOverlay.addEventListener('click', (e) => {
        // 点击遮罩本身或取消按钮关闭
        if (e.target === sheetOverlay || e.target.closest('.conv-actions-sheet-cancel')) {
            e.preventDefault();
            e.stopPropagation();
            closeConvActionsSheet();
            return;
        }

        const itemBtn = e.target.closest('.conv-actions-sheet-item');
        if (!itemBtn) return;

        e.preventDefault();
        e.stopPropagation();

        const action = itemBtn.dataset.action;
        const convId = currentActiveConvId;
        if (!convId) return;

        const wasDesktopPopover = !!(sheetOverlay && sheetOverlay.classList.contains('desktop-popover'));
        closeConvActionsSheet();

        const triggerAction = () => {
            switch (action) {
                case 'pin':
                    handlePinConversation(convId);
                    break;
                case 'rename':
                    openConvTitleModal(convId);
                    break;
                case 'duplicate':
                    handleDuplicateConversation(convId);
                    break;
                case 'avatar':
                    openConversationAvatarModal(convId);
                    break;
                case 'export':
                    openExportConvModal(convId);
                    break;
                case 'sync':
                    import('./conv-sync-modal.js?v=temp').then(({ openConvSyncModal }) => {
                        openConvSyncModal(convId);
                    }).catch(err => {
                        console.error('单会话云同步弹窗异常:', err);
                    });
                    break;
                case 'delete':
                    handleDeleteConversation(convId);
                    break;
                default:
                    break;
            }
        };

        // — 为什么这么写 —
        // 桌面端浮层直接淡出，无需等待移动端底部抽屉的收起延迟，立即呼起目标弹窗更跟手；
        // 移动端底部抽屉保留短暂收起缓冲，避免抽屉与新弹窗重叠闪烁。
        if (wasDesktopPopover) {
            triggerAction();
        } else {
            setTimeout(triggerAction, 120);
        }
    });

    // ESC 按键支持
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && sheetOverlay && sheetOverlay.classList.contains('active')) {
            closeConvActionsSheet();
        }
    });

    return sheetOverlay;
}

/**
 * 判断当前是否为桌面端精细指针环境（决定是否启用锚点浮层模式）
 * @returns {boolean}
 */
function isDesktopPopoverEnv() {
    return window.matchMedia && window.matchMedia('(hover: hover) and (pointer: fine)').matches;
}

/**
 * 计算桌面浮层的定位坐标（锚定触发按钮，视口边缘自动翻转/收缩）
 * @param {HTMLElement} anchorEl - 触发按钮元素
 * @param {HTMLElement} sheetEl - 浮层面板元素
 * @returns {{left: number, top: number, maxHeight: number}}
 */
function calcPopoverPosition(anchorEl, sheetEl) {
    const anchorRect = anchorEl.getBoundingClientRect();
    const sheetRect = sheetEl.getBoundingClientRect();
    const viewportW = window.innerWidth;
    const viewportH = window.innerHeight;
    const gap = 6; // 浮层与按钮的间隙
    const edgeMargin = 8; // 距视口边缘的最小安全距离

    // — 为什么这么写 —
    // 1. 水平方向：三点按钮位于行尾（靠近侧边栏右缘），浮层右缘与按钮右缘对齐向左展开，
    //    避免向右溢出视口；若仍会溢出左边界，则 clamp 回安全边距内；
    // 2. 垂直方向：默认在按钮下方展开；若下方剩余空间不足面板高度，则向上翻转贴按钮上方；
    // 3. maxHeight 兜底：极端矮窗口下面板超高时限制最大高度，配合 CSS overflow-y 滚动。
    let left = anchorRect.right - sheetRect.width;
    left = Math.max(edgeMargin, Math.min(left, viewportW - sheetRect.width - edgeMargin));

    const spaceBelow = viewportH - anchorRect.bottom - gap - edgeMargin;
    const spaceAbove = anchorRect.top - gap - edgeMargin;
    let top;
    let maxHeight = Math.min(sheetRect.height, viewportH - edgeMargin * 2);
    if (spaceBelow >= sheetRect.height || spaceBelow >= spaceAbove) {
        top = anchorRect.bottom + gap;
        maxHeight = Math.min(maxHeight, Math.max(spaceBelow, 120));
    } else {
        // 向上翻转：面板底缘贴按钮上缘
        maxHeight = Math.min(maxHeight, Math.max(spaceAbove, 120));
        top = anchorRect.top - gap - Math.min(sheetRect.height, maxHeight);
    }

    return { left, top, maxHeight };
}

/**
 * 打开会话操作底板
 * @param {string} convId - 会话ID
 * @param {object} [options] - 可选配置
 * @param {HTMLElement} [options.anchorEl] - 触发按钮元素（桌面端传入后启用锚点浮层模式）
 */
export function openConvActionsSheet(convId, options = {}) {
    if (!convId) return;
    currentActiveConvId = convId;

    const overlay = getOrCreateSheetOverlay();
    const conv = state.conversations[convId];
    if (!conv) return;

    // 模式判定：桌面端且传入了锚点按钮 → 锚点浮层；否则保持移动端底部抽屉
    const usePopover = isDesktopPopoverEnv() && !!options.anchorEl;
    overlay.classList.toggle('desktop-popover', usePopover);

    // 更新标题文本
    const titleEl = overlay.querySelector('.conv-actions-sheet-title');
    if (titleEl) {
        titleEl.textContent = conv.title || '未命名会话';
        titleEl.title = conv.title || '未命名会话';
    }

    // 更新置顶按钮文本与图标状态
    const pinBtn = overlay.querySelector('[data-action="pin"]');
    if (pinBtn) {
        const pinText = pinBtn.querySelector('.action-text');
        if (conv.pinned) {
            if (pinText) pinText.textContent = '取消置顶';
            pinBtn.innerHTML = `
                <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="20" x2="18" y2="10"></line><line x1="12" y1="20" x2="12" y2="4"></line><line x1="6" y1="20" x2="6" y2="14"></line></svg>
                <span class="action-text">取消置顶</span>
            `;
        } else {
            if (pinText) pinText.textContent = '置顶此对话';
            pinBtn.innerHTML = `
                <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="20" x2="12" y2="10"></line><polyline points="18 14 12 8 6 14"></polyline></svg>
                <span class="action-text">置顶此对话</span>
            `;
        }
    }

    // 每次打开前清理上一次浮层模式残留的内联定位，防止串模式（单例 overlay 双端复用）
    const sheetEl = overlay.querySelector('.conv-actions-sheet');
    if (sheetEl) {
        sheetEl.style.left = '';
        sheetEl.style.top = '';
        sheetEl.style.maxHeight = '';
    }

    // 激活显示
    overlay.classList.add('active');

    // 桌面浮层模式：激活后按锚点按钮计算定位（此时面板尺寸已可测量）
    if (usePopover && sheetEl) {
        const pos = calcPopoverPosition(options.anchorEl, sheetEl);
        sheetEl.style.left = `${pos.left}px`;
        sheetEl.style.top = `${pos.top}px`;
        sheetEl.style.maxHeight = `${pos.maxHeight}px`;
        bindPopoverAutoClose();
    }
}

/**
 * 关闭会话操作底板
 */
export function closeConvActionsSheet() {
    if (sheetOverlay) {
        // — 为什么这么写 —
        // 关闭时切勿立即移除 desktop-popover 或清空内联 left/top！
        // 否则在遮罩淡出过渡期间，桌面浮层会瞬间退化成移动端底部抽屉样式（出现“先往下滑消失”的异常闪动）。
        // 模式切换与内联坐标重置已由 openConvActionsSheet() 在下次打开前统一处理。
        sheetOverlay.classList.remove('active');
        unbindPopoverAutoClose();
    }
    currentActiveConvId = null;
}
