/**
 * @file app-dialog.js
 * @description 应用级统一确认/输入弹窗组件。
 *
 * — 为什么这么写 —
 * 1. 原生 confirm/prompt 样式不可控、阻塞主线程，且在多套主题与移动端下视觉割裂；
 * 2. 本组件每次调用动态创建独立 DOM，关闭后彻底移除，避免向 modals.html 继续堆积大段模板；
 * 3. 所有外部传入文本只通过 textContent/value/setAttribute 写入，杜绝把用户内容拼接进 innerHTML 造成 XSS；
 * 4. 项目内多个业务弹窗都监听 Esc，因此这里必须在 document 捕获阶段拦截 Esc，防止连带关闭底层业务弹窗；
 * 5. 多次连续调用通过 Promise 队列串行展示，避免多个弹窗叠放后关闭顺序与 Promise 结果错乱。
 */

const DIALOG_ICONS = {
    danger: '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>',
    confirm: '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"></path><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>',
    prompt: '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path></svg>',
    info: '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="16" x2="12" y2="12"></line><line x1="12" y1="8" x2="12.01" y2="8"></line></svg>'
};

// 相同内容的提示弹窗复用同一个 Promise，避免连续失败时把同一提示排成一长串
const pendingAlertKeys = new Map();

let dialogQueueTail = Promise.resolve();
let dialogIdSeed = 0;

/**
 * 将任意外部输入安全转换为字符串，避免 null/undefined 写入界面后出现异常文本
 * @param {*} value - 外部传入值
 * @returns {string} 可安全展示的字符串
 */
function toSafeText(value) {
    return value === undefined || value === null ? '' : String(value);
}

/**
 * 把弹窗打开动作排入串行队列
 * @param {Function} openDialog - 实际创建弹窗并返回结果 Promise 的函数
 * @returns {Promise<*>} 当前弹窗的用户操作结果
 */
function enqueueDialog(openDialog) {
    const resultPromise = dialogQueueTail.then(() => openDialog());
    // — 为什么这么写 —
    // 队列尾只负责调度，不能把某一次异常传播给后续弹窗；
    // 因此这里单独吞掉队列尾的 rejection，而原始 resultPromise 仍按原样返回给调用方。
    dialogQueueTail = resultPromise.catch(() => {});
    return resultPromise;
}

/**
 * 创建基础弹窗并等待用户操作
 * @param {object} config - 弹窗配置
 * @param {'confirm'|'prompt'|'alert'} config.type - 弹窗类型
 * @param {string} config.title - 标题
 * @param {string} config.message - 正文
 * @param {string} config.confirmText - 确认按钮文字
 * @param {string} config.cancelText - 取消按钮文字
 * @param {boolean} config.danger - 是否危险操作
 * @param {string} [config.defaultValue] - 输入框默认值
 * @param {string} [config.placeholder] - 输入框占位符
 * @returns {Promise<boolean|string|null>} confirm 返回 boolean；prompt 确认返回原始输入值，取消返回 null
 */
function openAppDialog(config) {
    return new Promise((resolve) => {
        const previousActiveElement = document.activeElement;
        const dialogId = ++dialogIdSeed;
        const titleId = `app-dialog-title-${dialogId}`;
        const messageId = `app-dialog-message-${dialogId}`;
        const isPrompt = config.type === 'prompt';
        const isAlert = config.type === 'alert';
        const cancelResult = isPrompt ? null : (isAlert ? undefined : false);

        const overlay = document.createElement('div');
        overlay.className = 'app-dialog-overlay';

        const panel = document.createElement('div');
        panel.className = 'app-dialog-panel';
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-modal', 'true');
        panel.setAttribute('aria-labelledby', titleId);
        panel.setAttribute('aria-describedby', messageId);

        const header = document.createElement('div');
        header.className = 'app-dialog-header';

        const iconWrap = document.createElement('span');
        iconWrap.className = `app-dialog-icon ${config.danger || config.alertType === 'error' ? 'app-dialog-icon-danger' : (config.alertType === 'warning' ? 'app-dialog-icon-warning' : 'app-dialog-icon-normal')}`;
        iconWrap.setAttribute('aria-hidden', 'true');
        // 图标是模块内部常量，不包含任何外部输入，因此可以使用 innerHTML 减少 SVG 节点样板代码
        iconWrap.innerHTML = DIALOG_ICONS[isPrompt ? 'prompt' : (isAlert ? (config.alertType === 'info' ? 'info' : 'danger') : (config.danger ? 'danger' : 'confirm'))];

        const titleEl = document.createElement('h2');
        titleEl.className = 'app-dialog-title';
        titleEl.id = titleId;
        titleEl.textContent = config.title;

        header.appendChild(iconWrap);
        header.appendChild(titleEl);

        const body = document.createElement('div');
        body.className = 'app-dialog-body';

        const messageEl = document.createElement('div');
        messageEl.className = 'app-dialog-message';
        messageEl.id = messageId;
        messageEl.textContent = config.message;
        body.appendChild(messageEl);

        let inputEl = null;
        if (isPrompt) {
            inputEl = document.createElement('input');
            inputEl.className = 'app-dialog-input';
            inputEl.type = 'text';
            inputEl.value = config.defaultValue;
            inputEl.setAttribute('placeholder', config.placeholder);
            inputEl.setAttribute('aria-label', config.title);
            body.appendChild(inputEl);
        }

        const footer = document.createElement('div');
        footer.className = 'app-dialog-footer';

        const cancelButton = document.createElement('button');
        cancelButton.type = 'button';
        cancelButton.className = 'app-dialog-button app-dialog-cancel';
        cancelButton.textContent = config.cancelText;

        const confirmButton = document.createElement('button');
        confirmButton.type = 'button';
        confirmButton.className = `app-dialog-button app-dialog-confirm ${config.danger ? 'app-dialog-confirm-danger' : ''}`;
        confirmButton.textContent = config.confirmText;

        // — 为什么这么写 —
        // 复制类辅助动作只作为提示弹窗的次要按钮存在：点击后执行调用方动作但绝不关闭弹窗，
        // 让用户可以复制完继续阅读正文；不传 secondaryAction 时完全不创建该节点，保持原单按钮行为。
        let secondaryButton = null;
        if (isAlert && config.secondaryAction && typeof config.secondaryAction.onClick === 'function') {
            secondaryButton = document.createElement('button');
            secondaryButton.type = 'button';
            secondaryButton.className = 'app-dialog-button app-dialog-cancel app-dialog-secondary';
            secondaryButton.textContent = toSafeText(config.secondaryAction.text || '次要操作');
        }

        // 单按钮提示弹窗不渲染取消按钮，保持语义清晰并避免键盘焦点落到无意义控件
        if (!isAlert) footer.appendChild(cancelButton);
        if (secondaryButton) footer.appendChild(secondaryButton);
        footer.appendChild(confirmButton);
        panel.appendChild(header);
        panel.appendChild(body);
        panel.appendChild(footer);
        overlay.appendChild(panel);

        let settled = false;

        /**
         * 恢复打开弹窗前的焦点，避免键盘用户的操作位置丢失
         */
        function restorePreviousFocus() {
            if (previousActiveElement && previousActiveElement.isConnected && typeof previousActiveElement.focus === 'function') {
                try {
                    previousActiveElement.focus({ preventScroll: true });
                } catch (_) {
                    // 某些特殊元素可能不支持 focus 参数，失败时不影响关闭流程
                }
            }
        }

        /**
         * 完成弹窗结果、锁定按钮并执行退出动画
         * @param {boolean|string|null} result - 返回给调用方的结果
         */
        function finish(result) {
            if (settled) return;
            settled = true;

            // resolve 前先禁用控件，防止用户双击或连按导致同一 Promise 被重复触发
            cancelButton.disabled = true;
            confirmButton.disabled = true;
            if (secondaryButton) secondaryButton.disabled = true;
            if (inputEl) inputEl.disabled = true;
            document.removeEventListener('keydown', handleEscapeKey, true);

            overlay.classList.remove('app-dialog-visible');
            overlay.classList.add('app-dialog-closing');

            const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            const removeDelay = reduceMotion ? 20 : 180;
            window.setTimeout(() => {
                overlay.remove();
                restorePreviousFocus();
                resolve(result);
            }, removeDelay);
        }

        /**
         * 捕获阶段拦截 Esc：只关闭当前确认弹窗，绝不让事件继续穿透到底层业务弹窗
         * @param {KeyboardEvent} event - 键盘事件
         */
        function handleEscapeKey(event) {
            if (event.key !== 'Escape' || settled) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            event.stopPropagation();
            finish(cancelResult);
        }

        document.addEventListener('keydown', handleEscapeKey, true);

        // 遮罩点击一律不关闭；这里同时阻止事件继续冒泡，避免触发页面级点击委托逻辑
        overlay.addEventListener('click', (event) => {
            event.stopPropagation();
        });
        // 点击遮罩空白处会让焦点落到 body，之后 Tab 会跳到底层页面；阻止默认行为让焦点留在弹窗内
        overlay.addEventListener('mousedown', (event) => {
            if (event.target === overlay) event.preventDefault();
        });

        cancelButton.addEventListener('click', () => finish(cancelResult));
        if (secondaryButton) {
            secondaryButton.addEventListener('click', () => {
                config.secondaryAction.onClick();
            });
        }
        confirmButton.addEventListener('click', () => {
            finish(isPrompt ? inputEl.value : (isAlert ? undefined : true));
        });

        if (inputEl) {
            inputEl.addEventListener('keydown', (event) => {
                // 中文输入法组词期间的 Enter 是选字，不是确认；isComposing 时必须忽略
                if (event.key === 'Enter' && !event.isComposing) {
                    event.preventDefault();
                    finish(inputEl.value);
                }
            });
        }

        panel.addEventListener('keydown', (event) => {
            if (event.key !== 'Tab') return;

            // — 为什么这么写 —
            // 弹窗内控件数量固定且很少，使用轻量 focus trap 即可满足键盘可达性；
            // 不必引入复杂依赖，也不监听全局键盘，降低与其他业务弹窗的耦合。
            const focusableElements = Array.from(panel.querySelectorAll('input, button')).filter((el) => !el.disabled);
            if (focusableElements.length === 0) {
                event.preventDefault();
                return;
            }

            const firstElement = focusableElements[0];
            const lastElement = focusableElements[focusableElements.length - 1];
            const activeElement = document.activeElement;

            if (event.shiftKey && (activeElement === firstElement || !panel.contains(activeElement))) {
                event.preventDefault();
                lastElement.focus();
            } else if (!event.shiftKey && (activeElement === lastElement || !panel.contains(activeElement))) {
                event.preventDefault();
                firstElement.focus();
            }
        });

        document.body.appendChild(overlay);

        requestAnimationFrame(() => {
            overlay.classList.add('app-dialog-visible');

            // — 焦点策略为什么这么定 —
            // 危险操作默认聚焦“取消”，让误按 Enter 走最安全分支；普通确认聚焦“确定”减少一步操作；
            // 输入弹窗聚焦输入框并全选默认值，方便大爷直接覆盖输入，与原生 prompt 的高效习惯一致。
            const focusTarget = isPrompt ? inputEl : (isAlert ? confirmButton : (config.danger ? cancelButton : confirmButton));
            if (focusTarget) {
                focusTarget.focus({ preventScroll: true });
                if (isPrompt) inputEl.select();
            }
        });
    });
}

/**
 * 显示统一确认弹窗
 * @param {string|object} options - 字符串时视为正文；对象支持 title/message/confirmText/cancelText/danger
 * @returns {Promise<boolean>} 确认返回 true，取消或 Esc 返回 false
 */
export function showConfirm(options) {
    const source = typeof options === 'string' ? { message: options } : (options || {});
    const config = {
        type: 'confirm',
        title: toSafeText(source.title || '确认操作'),
        message: toSafeText(source.message),
        confirmText: toSafeText(source.confirmText || '确定'),
        cancelText: toSafeText(source.cancelText || '取消'),
        danger: Boolean(source.danger)
    };
    return enqueueDialog(() => openAppDialog(config));
}

/**
 * 显示统一输入弹窗
 * @param {object} options - 支持 title/message/defaultValue/placeholder/confirmText/cancelText
 * @returns {Promise<string|null>} 确认返回输入框原始值（不 trim）；取消或 Esc 返回 null
 */
export function showPrompt(options) {
    const source = options || {};
    const config = {
        type: 'prompt',
        title: toSafeText(source.title || '请输入'),
        message: toSafeText(source.message),
        defaultValue: toSafeText(source.defaultValue),
        placeholder: toSafeText(source.placeholder),
        confirmText: toSafeText(source.confirmText || '确定'),
        cancelText: toSafeText(source.cancelText || '取消'),
        danger: false
    };
    return enqueueDialog(() => openAppDialog(config));
}


/**
 * 显示统一单按钮提示弹窗
 * @param {string|object} options - 字符串时视为正文；对象支持 title/message/confirmText/type/secondaryAction
 * @param {{ text: string, onClick: Function }} [options.secondaryAction] - 可选次要动作；点击只执行 onClick，不关闭弹窗
 * @returns {Promise<void>} 用户关闭弹窗后 resolve
 */
export function showAlert(options) {
    const source = typeof options === 'string' ? { message: options } : (options || {});
    const alertType = ['info', 'warning', 'error'].includes(source.type) ? source.type : 'info';
    const config = {
        type: 'alert',
        alertType,
        title: toSafeText(source.title || '提示'),
        message: toSafeText(source.message),
        confirmText: toSafeText(source.confirmText || '我知道了'),
        cancelText: '',
        danger: false,
        secondaryAction: source.secondaryAction
    };

    // — 为什么这么写 —
    // 保存失败等场景可能在一个事件循环内连续触发多次相同提示；相同 title+message 直接复用已有 Promise，
    // 既保留至少一次明确提示，又避免队列里堆出一串完全相同、必须逐个关闭的弹窗。
    const dedupeKey = config.title + '\n' + config.message;
    if (pendingAlertKeys.has(dedupeKey)) {
        return pendingAlertKeys.get(dedupeKey);
    }

    const alertPromise = enqueueDialog(() => openAppDialog(config)).finally(() => {
        pendingAlertKeys.delete(dedupeKey);
    });
    pendingAlertKeys.set(dedupeKey, alertPromise);
    return alertPromise;
}
