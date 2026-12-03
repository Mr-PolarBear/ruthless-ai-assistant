/**
 * @file chat-events.js
 * @description Handles chat-related events including message operations, history management, and chat interactions.
 */

import { dom } from './dom.js?v=temp';
import { state } from './state.js?v=temp';
import { handleSendMessage, switchToConversation, switchBranch } from './main.js?v=temp';
import { closeSidebarMobile } from './ui-events.js?v=temp';
import { renderHistory } from './sidebar.js?v=temp';
import { renderChatMessages, formatMessagePipeline, renderFormattedContent, populateModelSelector } from './renderer.js?v=temp';
import {
    enterEditMode, cancelEdit, smartCollapseStateCheck, addOrUpdateMessageFooter, 
    updateMessageActions, showCopyMenu, updateSingleMessageCollapseState, updateToggleButtonState
} from './message-manager.js?v=temp';
import { showFileViewer } from './attachment.js?v=temp';
import { saveToLocalStorage, saveMessageAsFile, isMessageHidden } from './utils.js?v=temp';
import { deleteConversation, saveConversation, getConversation } from './db.js?v=temp';
import { openConversationAvatarModal, openQuickHideModal, openConvTitleModal, openExportConvModal, openBranchSummaryConfirmModal } from './modals.js?v=temp';
import { adjustTextareaHeight, updateSendButtonState, notify } from './ui-updater.js?v=temp';
import { getHideSummaryForConversation } from './main.js?v=temp';
import { checkBranchMemoryStatus } from './summary-manager.js?v=temp';
// 乌鸦：导入代码预览管理器，用于在切换会话时关闭侧边栏
import { codePreviewManager } from './code-preview-manager.js?v=temp';
import { eventBus, EVENTS } from './services/event-bus.js?v=temp';
import { toggleConvSelection } from './batch-delete.js?v=temp';
import { openConvActionsSheet } from './modals/conv-actions-sheet.js?v=temp';
import { showConfirm } from './modals/app-dialog.js?v=temp';
import { draftManager } from './services/draft-manager.js?v=temp';
import { initQuoteManager } from './services/quote-manager.js?v=temp';
import { scrollManager } from './scroll-manager.js?v=temp';
import { normalizeRealtimeConfig } from './services/realtime-mode.js?v=temp';
import { isMobileDevice } from './services/viewport-manager.js?v=temp';

/**
 * Sets up chat-related event listeners
 */
export function setupChatEvents() {
    // Send button and message input
    setupMessageInputEvents();
    setupChoiceActionDelegation();

    // Chat message actions
    if (dom.chatMessages) dom.chatMessages.addEventListener('click', handleChatMessageActions);

    // 乌鸦：初始化划选文本「引用追问」浮动胶囊
    initQuoteManager();

    // History list actions
    if (dom.historyList) dom.historyList.addEventListener('click', handleHistoryListActions);
    // 乌鸦：也要为时间分组列表添加点击监听
    if (dom.historyGroupedList) dom.historyGroupedList.addEventListener('click', handleHistoryListActions);
    // 乌鸦：设置历史会话列表的触控与长按 500ms 呼出 Action Sheet
    setupHistoryListTouchAndLongPress();

    // Branch navigation
    if (dom.branchNavigator) dom.branchNavigator.addEventListener('click', (e) => {
        if (Object.keys(state.generatingMessages).length > 0) {
            e.preventDefault();
            e.stopPropagation();
            notify.warning('AI正在输出中，请等待结束后再切换分支');
            return;
        }
        
        if (e.target.closest('#prev-branch-btn')) switchBranch(-1);
        if (e.target.closest('#next-branch-btn')) switchBranch(1);
    });

    // History search
    if (dom.historySearchInput) dom.historySearchInput.addEventListener('input', renderHistory);

    // 乌鸦：汇话历史列表视图切换标签
    setupHistoryViewTabs();

    // API and Persona selectors in sidebar
    setupSidebarSelectors();
}

/**
 * 乌鸦：输入框为空时按方向键 ↑ 极速回填上一条发送的消息
 * 
 * — 为什么这么写 —
 * 1. 痛点：用户发完消息后如果发现打错字或想微调，以往必须鼠标向上翻动对准小编辑按钮点开；
 * 2. 遵循终端、Discord 等成熟工具惯例：在输入框为空时按下方向键 ↑，自动倒序查找最近一条用户发出的消息并完整填入；
 * 3. 严格校验输入框是否为空，当输入框已有内容或多行文本时光标正常上移，绝不冲突误触。
 */
function handleRecallLastMessage(e) {
    if (!dom.messageInput || dom.messageInput.value.trim() !== '') return;

    const conv = state.conversations[state.currentConversationId];
    if (!conv || !conv.branches || !conv.branches[conv.activeBranchIndex]) return;
    const branch = conv.branches[conv.activeBranchIndex];

    let lastUserMessage = null;
    for (let i = branch.length - 1; i >= 0; i--) {
        if (branch[i] && branch[i].role === 'user') {
            lastUserMessage = branch[i];
            break;
        }
    }

    if (!lastUserMessage) return;

    let textToRecall = '';
    if (typeof lastUserMessage.content === 'string') {
        textToRecall = lastUserMessage.content;
    } else if (Array.isArray(lastUserMessage.content)) {
        textToRecall = lastUserMessage.content
            .filter(p => p.type === 'text')
            .map(p => p.text)
            .join('\n');
    }

    if (textToRecall) {
        e.preventDefault();
        dom.messageInput.value = textToRecall;
        adjustTextareaHeight();
        // 光标定位在文本末尾，方便直接打字追加或按退格修改
        dom.messageInput.selectionStart = dom.messageInput.selectionEnd = dom.messageInput.value.length;
        if (dom.clearInputBtn) dom.clearInputBtn.classList.remove('hidden');
        if (typeof updateSendButtonState === 'function') {
            updateSendButtonState();
        }
        draftManager.handleInput(state.currentConversationId, textToRecall);
    }
}

/**
 * Sets up message input related events
 */
function setupMessageInputEvents() {
    if (dom.messageInput) {
        dom.messageInput.addEventListener('keydown', (e) => {
            // 输入框为空时按方向键 ↑ 极速回填上一条消息
            if (e.key === 'ArrowUp' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
                handleRecallLastMessage(e);
                return;
            }

            // — 为什么这么写 —
            // 1. 中文或多语言输入法在输入拼音/候选词时（IME 合成态），按回车通常用于确认拼音字母上屏，
            //    此时 e.isComposing 为 true（或 keyCode 229），必须严格阻断发送，防止误发半截拼音；
            if (e.isComposing || e.keyCode === 229) {
                return;
            }

            // 2. 手机模式检测：手机软键盘上的换行键本质触发的就是 Enter，且手机软键盘无法触发 Shift。
            //    为了彻底解决手机上按换行导致误发送的痛点，手机模式下一律不拦截 Enter，让其走原生换行，
            //    用户只有点击发送按钮才能发送；
            if (isMobileDevice()) {
                return;
            }

            // 3. PC 桌面端：按设置的发送快捷键判断
            const sendKey = state.appSettings.sendKey || 'enter';
            if (sendKey === 'button-only') {
                // 仅按钮发送模式：回车完全保留原生换行行为，不拦截也不触发发送
                return;
            }

            if (sendKey === 'enter' && e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                handleSendMessage();
            } else if (sendKey === 'ctrl-enter' && e.key === 'Enter' && e.ctrlKey) {
                e.preventDefault();
                handleSendMessage();
            }
        });
    }

    if (dom.sendButton) dom.sendButton.addEventListener('click', () => {
        if (dom.sendButton.classList.contains('stop')) {
            // 乌鸦：修复多会话停止 - 按当前会话 ID 取对应的 AbortController
            const currentController = state.abortControllers[state.currentConversationId];
            if (currentController) {
                currentController.abort();
            }
        } else {
            handleSendMessage();
        }
    });
}

/**
 * Sets up sidebar selector events
 */
function setupSidebarSelectors() {
    if (dom.apiSelector) dom.apiSelector.addEventListener('change', () => {
        const conv = state.conversations[state.currentConversationId];
        const apiId = dom.apiSelector.value;
        if (conv) {
            conv.apiEndpointId = apiId;
        }
        populateModelSelector(apiId);
        if (conv) {
            conv.apiModels = conv.apiModels || {};
            if (dom.modelSelector && dom.modelSelector.value && !dom.modelSelector.value.startsWith('__')) {
                conv.model = dom.modelSelector.value;
                conv.apiModels[apiId] = dom.modelSelector.value;
            }
            renderHistory();
            saveToLocalStorage();
        }
    });

    if (dom.personaSelector) dom.personaSelector.addEventListener('change', () => {
        const conv = state.conversations[state.currentConversationId];
        if (conv) {
            conv.personaId = dom.personaSelector.value === 'default' ? null : dom.personaSelector.value;
            saveToLocalStorage();
        }
    });
}

/**
 * Handles chat message action button clicks
 */
function handleChatMessageActions(e) {
    const button = e.target.closest('button');
    const attachmentDisplay = e.target.closest('.attachment-display');

    if (attachmentDisplay) {
        const fileName = attachmentDisplay.dataset.filename;
        const fileContent = attachmentDisplay.dataset.filecontent;
        showFileViewer(fileName, fileContent);
        return;
    }

    if (!button) return;

    const messageBubble = button.closest('.message-bubble');
    if (!messageBubble) return;

    const index = parseInt(messageBubble.dataset.index, 10);
    const conv = state.conversations[state.currentConversationId];
    if (!conv) return;
    const activeBranch = conv.branches[conv.activeBranchIndex];
    const message = activeBranch[index];

    if (button.classList.contains('toggle-collapse-btn')) {
        handleToggleCollapse(messageBubble, button);
    } else if (button.classList.contains('scroll-to-msg-top-btn') || button.closest('.scroll-to-msg-top-btn')) {
        e.stopPropagation();
        const topBtn = button.classList.contains('scroll-to-msg-top-btn') ? button : button.closest('.scroll-to-msg-top-btn');
        const bubble = topBtn.closest('.message-bubble');
        if (bubble) {
            const wrapper = bubble.closest('.message-wrapper') || bubble;

            // 乌鸦：如果消息正在生成（流式输出），点击“回本条顶部”后必须禁止后续流式渲染自动下拉到底部
            if (typeof scrollManager !== 'undefined' && scrollManager) {
                scrollManager.suppressAutoScroll = true;
                scrollManager.wheelLocked = true;
                scrollManager.immediateWheelLock = true;
            }

            // 平滑滚动至该消息开头
            wrapper.scrollIntoView({ behavior: 'smooth', block: 'start' });

            // 柔和高亮反馈
            wrapper.classList.add('floor-jump-highlight');
            setTimeout(() => {
                wrapper.classList.remove('floor-jump-highlight');
            }, 1200);
        }
    } else if (button.classList.contains('quick-hide-btn')) {
        e.stopPropagation();
        const floor = parseInt(messageBubble.dataset.index, 10) + 1;
        openQuickHideModal(floor);
    } else if (button.classList.contains('delete-message-btn')) {
        handleDeleteMessage(activeBranch, index);
    } else if (button.classList.contains('relay-regenerate-btn') || button.closest('.relay-regenerate-btn')) {
        e.stopPropagation();
        if (typeof codePreviewManager !== 'undefined') {
            codePreviewManager.close();
        }
        const branchFromIndex = message.role === 'user' ? index : index - 1;
        if (branchFromIndex >= 0) {
            handleSendMessage({ isBranching: true, branchFromIndex });
        }
    } else if (button.classList.contains('relay-delete-msg-btn') || button.closest('.relay-delete-msg-btn')) {
        e.stopPropagation();
        if (activeBranch && index >= 0) {
            activeBranch.splice(index, 1);
            if (conv) {
                conv.lastModified = new Date().toISOString();
                saveConversation(conv.id, conv);
            }
            renderChatMessages();
            notify.success('已删除过期消息');
        }
    } else if (button.classList.contains('toggle-md-btn')) {
        handleToggleMarkdown(messageBubble, button, message);
    } else if (button.classList.contains('branch-btn')) {
        // 点击重新生成时，关闭代码预览侧边栏，因为旧内容已失效
        if (typeof codePreviewManager !== 'undefined') {
            codePreviewManager.close();
        }
        const branchFromIndex = message.role === 'user' ? index : index - 1;
        if (branchFromIndex < 0) return;

        const convId = state.currentConversationId;
        const conv = state.conversations[convId];
        const currentActiveBranch = conv && conv.branches ? conv.branches[conv.activeBranchIndex] : [];
        const targetMsg = currentActiveBranch ? currentActiveBranch[branchFromIndex] : null;
        const hideConfig = getHideSummaryForConversation(convId);
        const branchFloor = branchFromIndex + 1;

        // — 为什么这么写 —
        // 1. 如果要分叉重发的消息本身已被标记为隐藏，拦截并提示用户先解除隐藏，避免新分支产生不可见的逻辑混乱
        if (isMessageHidden(targetMsg, branchFloor, hideConfig)) {
            notify.warning(`第 ${branchFloor} 楼当前处于已隐藏状态，重发前请先取消该消息的隐藏（点击右侧 👁️ 图标即可解除）`);
            return;
        }

        // 2. 智能检测分叉重发楼层与当前长期记忆的时间线因果一致性
        const checkResult = checkBranchMemoryStatus(convId, branchFloor);
        if (checkResult.needPrompt) {
            openBranchSummaryConfirmModal({
                convId,
                branchFromIndex,
                checkResult,
                onProceed: () => {
                    handleSendMessage({ isBranching: true, branchFromIndex });
                }
            });
            return;
        }

        // 无因果冲突，直接开启重发
        handleSendMessage({ isBranching: true, branchFromIndex });
    } else if (button.classList.contains('edit-btn')) {
        enterEditMode(messageBubble, message);
    } else if (button.classList.contains('save-edit-btn')) {
        handleSaveEdit(messageBubble, message, index);
    } else if (button.classList.contains('cancel-edit-btn')) {
        cancelEdit(messageBubble);
    } else if (button.classList.contains('copy-message-btn')) {
        showCopyMenu(button, message);
    } else if (button.classList.contains('save-message-btn')) {
        saveMessageAsFile(message);
    } else if (button.classList.contains('mindmap-btn')) {
        import('./services/mindmap-manager.js?v=temp').then(({ mindmapManager }) => {
            mindmapManager.open(message, index);
        });
    } else if (button.classList.contains('share-card-btn')) {
        import('./services/share-card-manager.js?v=temp').then(({ shareCardManager }) => {
            shareCardManager.open(message, index);
        });
    }
}

// 乌鸦：长按手势与触控防误触状态变量
let longPressTimer = null;
let longPressTargetItem = null;
let isHistoryLongPressTriggered = false;
let touchStartX = 0;
let touchStartY = 0;
const LONG_PRESS_DURATION = 500; // 500毫秒长按判定
const MOVE_THRESHOLD = 10; // 超过10px视为用户在滑动列表，立即取消长按

/**
 * 乌鸦：设置历史会话列表的触控与长按事件监听
 * 
 * — 为什么这么写 —
 * 1. 移动端和触屏设备上，原本桌面端排布的 6 个小按钮极易在用户滑动或点选切换会话时被误触；
 * 2. 引入长按 500ms 手势，当用户长按任意会话条目时，直接呼出全功能 Action Sheet；
 * 3. 监听 touchmove，当手指位移超过 10px 时立即取消长按，保证顺畅自然的列表上下滚动体验；
 * 4. 长按触发后立即屏蔽伴随的 click 事件，防止松手后触发意外的会话切换。
 */
export function setupHistoryListTouchAndLongPress() {
    const cancelLongPress = () => {
        if (longPressTimer) {
            clearTimeout(longPressTimer);
            longPressTimer = null;
        }
        longPressTargetItem = null;
    };

    const attachTouchListeners = (container) => {
        if (!container) return;

        container.addEventListener('touchstart', (e) => {
            if (e.touches.length !== 1) {
                cancelLongPress();
                return;
            }

            // 批量选择模式下不启用长按，避免干扰复选操作
            if (state.batchSelectMode) return;

            const item = e.target.closest('.history-item');
            if (!item) return;

            // 如果触摸在明确的独立按钮上（如三点按钮），由按钮单独的 click 处理，不触发条目整体长按
            if (e.target.closest('button')) return;

            const touch = e.touches[0];
            touchStartX = touch.clientX;
            touchStartY = touch.clientY;
            longPressTargetItem = item;
            isHistoryLongPressTriggered = false;

            cancelLongPress();
            longPressTimer = setTimeout(() => {
                if (!longPressTargetItem) return;
                isHistoryLongPressTriggered = true;
                const convId = longPressTargetItem.dataset.id;

                // 触觉震动反馈（如果硬件支持）
                if (navigator.vibrate) {
                    try { navigator.vibrate(35); } catch (_) {}
                }

                // 唤起会话管理 Action Sheet
                if (convId) {
                    openConvActionsSheet(convId);
                }

                cancelLongPress();
            }, LONG_PRESS_DURATION);
        }, { passive: true });

        container.addEventListener('touchmove', (e) => {
            if (!longPressTimer) return;
            const touch = e.touches[0];
            if (!touch) return;

            const deltaX = Math.abs(touch.clientX - touchStartX);
            const deltaY = Math.abs(touch.clientY - touchStartY);
            // 超过阈值判定为滚动列表，立即取消长按
            if (deltaX > MOVE_THRESHOLD || deltaY > MOVE_THRESHOLD) {
                cancelLongPress();
            }
        }, { passive: true });

        container.addEventListener('touchend', () => {
            cancelLongPress();
            if (isHistoryLongPressTriggered) {
                // 等待合成 click 事件分发完成后重置，防止误触发会话切换
                setTimeout(() => {
                    isHistoryLongPressTriggered = false;
                }, 350);
            }
        }, { passive: true });

        container.addEventListener('touchcancel', () => {
            cancelLongPress();
            isHistoryLongPressTriggered = false;
        }, { passive: true });

        // 移动端长按唤起 Action Sheet 时，阻止系统原生上下文菜单
        container.addEventListener('contextmenu', (e) => {
            if (isHistoryLongPressTriggered || (window.innerWidth <= 1024 && e.target.closest('.history-item'))) {
                e.preventDefault();
            }
        });
    };

    if (dom.historyList) attachTouchListeners(dom.historyList);
    if (dom.historyGroupedList) attachTouchListeners(dom.historyGroupedList);
}

/**
 * Handles history list item clicks
 */
function handleHistoryListActions(e) {
    // — 为什么这么写 —
    // 1. 如果长按手势刚刚触发过，抑制伴随的合成点击事件，防止误切会话或误触按钮
    if (isHistoryLongPressTriggered) {
        e.stopPropagation();
        e.preventDefault();
        isHistoryLongPressTriggered = false;
        return;
    }

    const item = e.target.closest('.history-item');
    if (!item) return;

    const id = item.dataset.id;
    const button = e.target.closest('button');
    
    if (button && button.classList.contains('pin-conv-btn')) {
        e.stopPropagation();
        handlePinConversation(id);
    } else if (button && button.classList.contains('copy-conv-btn')) {
        e.stopPropagation();
        handleDuplicateConversation(id);
    } else if (button && button.classList.contains('delete-btn')) {
        e.stopPropagation();
        handleDeleteConversation(id);
    } else if (button && button.classList.contains('edit-history-btn')) {
        e.stopPropagation();
        openConvTitleModal(id);
    } else if (button && button.classList.contains('export-conv-btn')) {
        e.stopPropagation();
        openExportConvModal(id);
    } else if (button && button.classList.contains('sync-conv-btn')) {
        e.stopPropagation();
        import('./modals/conv-sync-modal.js?v=temp').then(({ openConvSyncModal }) => {
            openConvSyncModal(id);
        }).catch(err => {
            console.error('打开单会话云同步弹窗异常:', err);
        });
    } else if (button && button.classList.contains('set-conv-avatar-btn')) {
        const btn = e.target.closest('.set-conv-avatar-btn');
        if (!btn) return;
        const convId = btn.dataset.id;
        if (!convId) return;
        openConversationAvatarModal(convId);
    } else if (button && button.classList.contains('more-conv-btn')) {
        // 点击三点图标弹出会话管理操作面板：
        // 桌面端传入按钮元素作为锚点 → 浮层小菜单；移动端忽略锚点 → 底部抽屉
        e.stopPropagation();
        openConvActionsSheet(id, { anchorEl: button });
    } else {
        // 批量选择模式下拦截点击，执行勾选切换，不触发会话跳转
        if (state.batchSelectMode) {
            e.stopPropagation();
            toggleConvSelection(id);
            return;
        }

        if (shouldBlockConversationSwitch()) {
            notify.warning('当前会话正在进行包含MCP工具的对话，请等待回复结束后，再进行会话切换。');
            return;
        }
                
                            eventBus.emit(EVENTS.CONVERSATION_SWITCH_START, {
                
                                from: state.currentConversationId,
                
                                to: id
                
                            });
                
                            
                
                            // 乌鸦：旧的直接调用已移除，实现了模块解耦
                
                            // codePreviewManager.close();
                
                            // codePreviewManager.suppress(800); 
                
                            
                
            switchToConversation(id);
            if (window.innerWidth <= 768) {
                closeSidebarMobile();
            }
        }
    }

/**
 * 乌鸦：检查是否应该阻止会话切换
 * 当用户勾选了MCP工具中的任意持久化变量，且系统当前存在处于回复中的消息时，返回true
 */
export function shouldBlockConversationSwitch() {
    // 检查是否勾选了MCP工具中的任意持久化变量
    const hasSelectedTools = state.mcpSettings.selectedTools && state.mcpSettings.selectedTools.length > 0;
    
    // 检查系统当前是否存在处于回复中的消息
    let hasGeneratingMessage = false;
    if (state.generatingMessages) {
        hasGeneratingMessage = Object.keys(state.generatingMessages).some(key => {
            return state.generatingMessages[key] === true;
        });
    }
    
    // 检查MCP会话管理器中是否有活跃的请求
    let hasActiveMCPRequests = false;
    if (window.mcpSessionManager && window.mcpSessionManager.activeRequests) {
        hasActiveMCPRequests = window.mcpSessionManager.activeRequests.size > 0;
    }
    
    // 乌鸦：文件解析中也要阻止会话切换（无论是否有MCP工具）
    if (state.isParsingFile) return true;
    
    // 当两个条件都满足时，阻止会话切换
    return hasSelectedTools && (hasGeneratingMessage || hasActiveMCPRequests || state.isFollowUpStreamActive);
}

/**
 * Handles message collapse toggle
 */
function handleToggleCollapse(messageBubble, button) {
    const contentEl = messageBubble.querySelector('.message-content');
    if (!contentEl) return;

    const isNowExpanded = !contentEl.classList.contains('expanded');
    contentEl.classList.toggle('expanded', isNowExpanded);
    contentEl.classList.toggle('collapsible', !isNowExpanded);

    // 乌鸦：联动折叠/展开MCP和二次分析容器
    const mcpContainer = messageBubble.querySelector('.tool-calls-container');
    if (mcpContainer) {
        mcpContainer.style.display = isNowExpanded ? '' : 'none';
    }
    const analysisContainer = messageBubble.querySelector('.analysis-result-container');
    if (analysisContainer) {
        analysisContainer.style.display = isNowExpanded ? '' : 'none';
    }

    // 乌鸦：如果主消息正在被折叠，则强制将所有内部的MCP块也重置为折叠状态
    if (!isNowExpanded) {
        const mcpResultDivs = messageBubble.querySelectorAll('.tool-call-result');
        mcpResultDivs.forEach(resultDiv => {
            resultDiv.style.display = 'none';
        });

        const mcpCollapseBtns = messageBubble.querySelectorAll('.mcp-collapse-btn');
        mcpCollapseBtns.forEach(btn => {
            btn.textContent = '🔼';
            btn.title = '展开结果';
        });
    }

    // 乌鸦：使用统一的状态管理，替换手动按钮文字设置
    updateToggleButtonState(messageBubble, true);
}

/**
 * Handles message deletion
 */
async function handleDeleteMessage(activeBranch, index) {
    if (await showConfirm({
        title: '删除消息',
        message: '确定要删除这条消息吗？此操作不可恢复。',
        confirmText: '删除',
        danger: true
    })) {
        activeBranch.splice(index, 1);
        const conv = state.conversations[state.currentConversationId];
        if (conv) {
            await saveConversation(state.currentConversationId, conv);
        }
        renderChatMessages();
    }
}

/**
 * Handles markdown display toggle
 */
async function handleToggleMarkdown(messageBubble, button, message) {
    const contentEl = messageBubble.querySelector('.message-content');
    if (!contentEl) return;

    const currentMode = contentEl.dataset.viewMode || 'md';
    const mdSource = message.content;

    if (currentMode === 'md') {
        const newContentEl = contentEl.cloneNode(false);
        
        const pre = document.createElement('pre');
        pre.textContent = mdSource;
        pre.style.whiteSpace = 'pre-wrap';
        pre.style.wordBreak = 'break-all';
        pre.style.padding = '10px';
        pre.style.boxSizing = 'border-box';
        newContentEl.appendChild(pre);
        
        newContentEl.dataset.viewMode = 'raw';
        button.title = '切换为Markdown渲染';
        if (message.role === 'user') {
            newContentEl.classList.add('raw-view-user-bg');
        }
        contentEl.parentNode.replaceChild(newContentEl, contentEl);

        updateSingleMessageCollapseState(messageBubble);

    } else {
        const formattedHtml = await formatMessagePipeline(mdSource, message.role);
        renderFormattedContent(contentEl, formattedHtml);
        contentEl.dataset.viewMode = 'md';
        button.title = '切换为原文';
        if (message.role === 'user') {
            contentEl.classList.remove('raw-view-user-bg');
        }
        updateSingleMessageCollapseState(messageBubble);
    }
}

/**
 * Handles saving message edits
 */
async function handleSaveEdit(messageBubble, message, index) {
    const newContent = messageBubble.querySelector('textarea').value;
    delete message.originalContent;
    message.content = newContent;
    message.timestamp = new Date().toISOString();

    messageBubble.classList.remove('editing');
    const actionsEl = messageBubble.querySelector('.message-actions');
    if (actionsEl) actionsEl.style.display = 'flex';

    const contentEl = messageBubble.querySelector('.message-content');
    const formattedHtml = await formatMessagePipeline(newContent, message.role);
    renderFormattedContent(contentEl, formattedHtml);
    contentEl.classList.remove('expanded');

    smartCollapseStateCheck(contentEl);
    addOrUpdateMessageFooter(messageBubble, message);
    updateMessageActions(actionsEl, message, index);

    // 乌鸦：改造 - 直接调用单个会话保存，确保性能和数据一致性
    const conv = state.conversations[state.currentConversationId];
    if (conv) {
        await saveConversation(state.currentConversationId, conv);
    }
}

/**
 * Handles conversation pinning
 */
export async function handlePinConversation(id) {
    const conv = state.conversations[id];
    if (conv) {
        conv.pinned = !conv.pinned;
        await saveConversation(id, conv);
        renderHistory();
    }
}

/**
 * 复制对话（调用智能分支对比与减负弹窗 Plan B）
 * @param {string} id - 原会话ID
 */
export async function handleDuplicateConversation(id) {
    if (!id) return;
    try {
        const { openCopyConversationModal } = await import('./modals/copy-conv-modal.js?v=temp');
        await openCopyConversationModal(id);
    } catch (err) {
        console.error('[chat-events] 打开复制会话弹窗失败:', err);
    }
}

/**
 * Handles conversation deletion
 */
export async function handleDeleteConversation(id) {
    if (!(await showConfirm({
        title: '移入回收站',
        message: '确定要将该会话移入回收站吗？\n（回收站将安全保留 10 天，随时可恢复）',
        confirmText: '移入回收站',
        danger: true
    }))) return;

    try {
        const { trashManager } = await import('./services/trash-manager.js?v=temp');
        const res = await trashManager.moveToTrash(id);
        if (res) {
            const { notify } = await import('./ui-updater.js?v=temp');
            notify.success('会话已移入回收站');
        }
    } catch (err) {
        console.error("移入回收站失败:", err);
    }
}

/**
 * 乌鸦：设置汇话历史列表视图切换标签按需
 */
function setupHistoryViewTabs() {
    const tabs = document.querySelectorAll('.history-view-tab[data-view]');
    const simpleView = document.getElementById('history-list');
    const groupedView = document.getElementById('history-grouped-list');
    const trashView = document.getElementById('history-trash-list');

    if (!simpleView || !groupedView) return;

    const currentView = localStorage.getItem('historyViewMode') || 'simple';
    tabs.forEach(tab => {
        if (tab.dataset.view === currentView) {
            tab.classList.add('active');
        } else {
            tab.classList.remove('active');
        }
    });

    const updateViewDisplay = (viewMode) => {
        if (viewMode === 'grouped') {
            simpleView.style.display = 'none';
            groupedView.style.display = 'block';
            if (trashView) trashView.style.display = 'none';
        } else if (viewMode === 'trash') {
            simpleView.style.display = 'none';
            groupedView.style.display = 'none';
            if (trashView) trashView.style.display = 'flex';
        } else {
            simpleView.style.display = 'block';
            groupedView.style.display = 'none';
            if (trashView) trashView.style.display = 'none';
        }
    };

    tabs.forEach(tab => {
        tab.addEventListener('click', (e) => {
            e.stopPropagation();
            const viewMode = tab.dataset.view;
            
            if (tab.classList.contains('active')) return;

            // 切换视图时若处于批量删除模式，主动退出批量模式
            if (state.batchSelectMode) {
                import('./batch-delete.js?v=temp').then(({ exitBatchMode }) => {
                    exitBatchMode();
                }).catch(() => {});
            }
            
            tabs.forEach(t => t.classList.remove('active'));
            tab.classList.add('active');
            
            localStorage.setItem('historyViewMode', viewMode);
            updateViewDisplay(viewMode);
            renderHistory();
        });
    });

    updateViewDisplay(currentView);
}

/**
 * 弹出提示选择插入模式（覆盖、追加到底部、追加在顶部）
 * @param {string} text - 待插入的文本
 */
export function promptChoiceInsertMode(text) {
    if (!text || typeof text !== 'string') return;
    const modal = document.getElementById('choice-insert-action-modal');
    const preview = document.getElementById('choice-insert-preview');
    const replaceBtn = document.getElementById('choice-act-replace');
    const appendBottomBtn = document.getElementById('choice-act-append-bottom');
    const appendTopBtn = document.getElementById('choice-act-append-top');
    const closeBtn = document.getElementById('choice-insert-close-btn');

    if (!modal) {
        // 降级兜底直接填入
        applyInsertTextToInput(text, 'replace');
        return;
    }

    if (preview) {
        preview.textContent = text;
    }

    const close = () => {
        modal.classList.remove('visible');
        modal.style.display = 'none';
        cleanup();
    };

    const handleAction = (mode) => {
        applyInsertTextToInput(text, mode);
        close();
    };

    const onReplace = () => handleAction('replace');
    const onAppendBottom = () => handleAction('append_bottom');
    const onAppendTop = () => handleAction('append_top');

    const cleanup = () => {
        if (replaceBtn) replaceBtn.removeEventListener('click', onReplace);
        if (appendBottomBtn) appendBottomBtn.removeEventListener('click', onAppendBottom);
        if (appendTopBtn) appendTopBtn.removeEventListener('click', onAppendTop);
        if (closeBtn) closeBtn.removeEventListener('click', close);
        modal.removeEventListener('click', onModalClick);
    };

    const onModalClick = (e) => {
        if (e.target === modal) close();
    };

    if (replaceBtn) replaceBtn.addEventListener('click', onReplace);
    if (appendBottomBtn) appendBottomBtn.addEventListener('click', onAppendBottom);
    if (appendTopBtn) appendTopBtn.addEventListener('click', onAppendTop);
    if (closeBtn) closeBtn.addEventListener('click', close);
    modal.addEventListener('click', onModalClick);

    modal.style.display = 'flex';
    modal.classList.add('visible');
}

/**
 * 将文本按指定模式注入到输入框
 * @param {string} text - 待插入文本
 * @param {'replace'|'append_bottom'|'append_top'} mode - 插入模式
 */
export function applyInsertTextToInput(text, mode = 'replace') {
    const textarea = dom.messageInput || document.getElementById('message-input');
    if (!textarea) return;

    const current = textarea.value.trim();
    if (mode === 'append_bottom') {
        textarea.value = current ? `${current}\n${text}` : text;
    } else if (mode === 'append_top') {
        textarea.value = current ? `${text}\n${current}` : text;
    } else {
        textarea.value = text;
    }

    // 触发自适应高度
    adjustTextareaHeight();
    // 触发发送按钮激活状态
    updateSendButtonState();

    // 聚焦输入框并将光标移至末尾
    textarea.focus();
    const len = textarea.value.length;
    textarea.setSelectionRange(len, len);

    // 顺滑平顺滚动至输入框可视区域
    textarea.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

/**
 * 全局提供的文本快速填入输入框方法（供正则生成的 HTML/JS 或按钮直接调用）
 * @param {string} text - 要插入到输入框的文本
 * @param {'replace'|'append_bottom'|'append_top'|null} [mode=null] - 插入模式，不传则弹出模式选择弹窗
 */
export function userDefaultClick(text, mode = null) {
    if (text === undefined || text === null) return;
    const content = typeof text === 'string' ? text : String(text);
    if (!content) return;

    if (mode) {
        applyInsertTextToInput(content, mode);
    } else {
        promptChoiceInsertMode(content);
    }
}

// 挂载至全局 window 对象，确保内联 onclick 或外部正则脚本能直接访问
if (typeof window !== 'undefined') {
    window.userDefaultClick = userDefaultClick;
    window.promptChoiceInsertMode = promptChoiceInsertMode;
}

/**
 * 设置针对剧情选项等快速填入卡片的全局点击事件委托代理
 * （规避 DOMPurify 剥离内联 onclick，即便不关闭 XSS 防护也能 100% 触发）
 */
function setupChoiceActionDelegation() {
    document.addEventListener('click', (e) => {
        // 支持 Shadow DOM 内部穿透事件 target 获取
        const path = (e.composedPath && e.composedPath()) || [];
        let target = path[0] || e.target;
        if (!target) return;

        // 如果点击的是 details 的 summary 展开收起，则不拦截
        if (target.tagName === 'SUMMARY' || target.closest('summary')) return;

        let choiceElem = null;
        for (const el of path) {
            if (el.nodeType === 1 && (el.matches('.story-choice-item, .user-default-click-btn, [data-default-text]'))) {
                choiceElem = el;
                break;
            }
        }
        if (!choiceElem && target.closest) {
            choiceElem = target.closest('.story-choice-item, .user-default-click-btn, [data-default-text]');
        }

        if (choiceElem) {
            const defaultText = choiceElem.getAttribute('data-default-text') || choiceElem.textContent.trim();
            if (defaultText) {
                e.preventDefault();
                e.stopPropagation();
                userDefaultClick(defaultText);
            }
        }
    });
}



