// db-choose.js
// 数据库选择弹窗及相关逻辑
import { state } from './state.js?v=temp';
import { dom } from './dom.js?v=temp';
import { saveConversation } from './db.js?v=temp';
import { saveToLocalStorage } from './utils.js?v=temp';

export function showDbChooseModal(currentDbId, onChoose) {
    let modal = document.getElementById('db-choose-modal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'db-choose-modal';
        modal.className = 'modal';
        modal.innerHTML = `
            <div class="modal-body">
                <h3>选择数据库</h3>
                <div id="db-choose-list"></div>
                <div style="display:flex;justify-content:space-between;align-items:center;margin-top:12px;gap:8px;">
                    <button id="db-choose-clear" type="button" style="color:#e53935;">清空</button>
                    <div style="flex:1;text-align:right;">
                        <button id="db-choose-cancel" type="button">取消</button>
                        <button id="db-choose-confirm" type="button" disabled>确定</button>
                    </div>
                </div>
            </div>
        `;
        document.body.appendChild(modal);
    }
    const list = modal.querySelector('#db-choose-list');
    const confirmBtn = modal.querySelector('#db-choose-confirm');
    list.innerHTML = '';
    // 若当前会话已绑定有效数据库，刚打开弹窗即允许直接点“确定”，无需来回切换触发 change
    let selectedId = (currentDbId && state.dbConnections && state.dbConnections[currentDbId]) ? currentDbId : null;
    confirmBtn.disabled = !selectedId;

    Object.values(state.dbConnections || {}).forEach(conn => {
        const item = document.createElement('div');
        item.className = 'db-choose-item';

        const label = document.createElement('label');
        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = 'db-choose-radio';
        radio.value = conn.id;
        radio.checked = conn.id === currentDbId;

        const textSpan = document.createElement('span');
        const schemaSuffix = conn.type === 'gaussdb' ? `/${(conn.schema || '').trim() || 'public'}` : '';
        const fullText = `${conn.name} (${conn.type}@${conn.host}${conn.port ? ':' + conn.port : ''}${schemaSuffix})`;
        textSpan.textContent = fullText;
        textSpan.title = fullText;

        label.append(radio, textSpan);
        item.appendChild(label);
        list.appendChild(item);
    });
    list.querySelectorAll('input[type=radio]').forEach(radio => {
        radio.onchange = () => {
            selectedId = radio.value;
            modal.querySelector('#db-choose-confirm').disabled = false;
        };
    });
    modal.querySelector('#db-choose-cancel').onclick = () => {
        modal.style.display = 'none';
    };
    modal.querySelector('#db-choose-confirm').onclick = () => {
        if (selectedId) {
            onChoose(selectedId);
            modal.style.display = 'none';
        }
    };
    // 清空按钮逻辑
    const clearBtn = modal.querySelector('#db-choose-clear');
    if (clearBtn) {
        clearBtn.onclick = async () => {
            // 清除当前会话的dbId并持久化
            if (state.currentConversationId && state.conversations[state.currentConversationId]) {
                state.conversations[state.currentConversationId].dbId = undefined;
                await saveConversation(state.currentConversationId, state.conversations[state.currentConversationId]);
                await saveToLocalStorage();
                if (typeof onChoose === 'function') onChoose(undefined);
            }
            modal.style.display = 'none';
        };
    }
    modal.style.display = 'flex';
}

export function hideDbChooseModal() {
    const modal = document.getElementById('db-choose-modal');
    if (modal) modal.style.display = 'none';
}
