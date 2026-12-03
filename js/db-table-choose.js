// db-table-choose.js
// Added clear button for search, character limit, and sample data (top 3 rows) preview & injection.

import { notify } from './ui-updater.js?v=temp';
import {
    SAMPLE_MAX_ROWS,
    getTableSampleKey,
    getCachedTableSample,
    truncateSampleCell
} from './db-context-builder.js?v=temp';

// --- Module-level state and constants ---
let modal = null;

const pageState = {
    pageNum: 1,
    pageSize: 20,
    dbConnStr: '',
    tableName: '' // For search
};
let selectedTables = [];
let sampleSelectedTables = []; // 勾选了“附带3行样例”的表名列表
let currentPageRecords = []; // 乌鸦：缓存当前页数据，包含表结构
const sampleLoadingSet = new Set(); // 正在拉取样例的表名，防止重复并发请求
const sampleErrorMap = new Map(); // 拉取失败的表名 -> 错误提示
let onSwitchDbCallback = null; // 返回重新选库的回调

// --- Core Functions ---

function getCurrentConversation() {
    const windowState = window.state;
    return windowState?.conversations?.[windowState.currentConversationId] ?? null;
}

/**
 * 解析当前可用的后端表信息接口 URL
 * — 为什么这么写 —
 * 1. 表结构分页查询与表数据样例预览共用同一个 POST /getTableInfoWithPage 接口；
 * 2. 抽取统一解析函数，优先读取全局接口设置，未配置时回退当前会话或选中的 API 端点。
 * @returns {string} 接口 URL；无法解析时返回空字符串
 */
function resolveDbTableApiUrl() {
    let apiBase = window.state?.appSettings?.dbTableFetchUrl?.trim() || '';
    if (apiBase) return apiBase;

    const conv = getCurrentConversation();
    const apiId = conv?.apiEndpointId || window.dom?.apiSelector?.value;
    const apiObj = (window.state?.apiEndpoints && window.state.apiEndpoints[apiId]) ||
                   (window.API_PRESETS && window.API_PRESETS[apiId]);
    if (!apiObj || !apiObj.url) return '';

    const rawUrl = apiObj.url.trim();
    try {
        const u = new URL(rawUrl);
        if (u.pathname && u.pathname !== '/') {
            const segments = u.pathname.split('/').filter(Boolean);
            segments.pop();
            segments.push('getTableInfoWithPage');
            u.pathname = '/' + segments.join('/');
        } else {
            u.pathname = '/getTableInfoWithPage';
        }
        return u.toString();
    } catch (_) {
        return rawUrl.endsWith('/') ? `${rawUrl}getTableInfoWithPage` : `${rawUrl}/getTableInfoWithPage`;
    }
}

/**
 * 从后端多形态分页响应中提取 records 与成功状态
 * @param {*} data - 后端 JSON 响应
 * @returns {{ ok: boolean, records: Array, total: number, current: number, size: number, errorMsg: string }}
 */
function parseTableApiResponse(data, fallbackPage, fallbackSize) {
    let records = null;
    let total = 0;
    let current = fallbackPage;
    let size = fallbackSize;

    if (data) {
        if (data.data && Array.isArray(data.data.records)) {
            records = data.data.records;
            total = data.data.total ?? records.length;
            current = data.data.current ?? fallbackPage;
            size = data.data.size ?? fallbackSize;
        } else if (Array.isArray(data.records)) {
            records = data.records;
            total = data.total ?? records.length;
            current = data.current ?? fallbackPage;
            size = data.size ?? fallbackSize;
        } else if (Array.isArray(data.data)) {
            records = data.data;
            total = data.total ?? records.length;
        } else if (Array.isArray(data)) {
            records = data;
            total = records.length;
        }
    }

    const ok = records !== null && (
        data.status === 100 ||
        data.status === 200 ||
        data.code === 200 ||
        data.code === 0 ||
        data.code === '200' ||
        data.code === '0' ||
        data.success === true ||
        (!data.error && !data.msg && !data.message)
    );

    const errorMsg = (data && (data.msg || data.message || data.error)) || '后端返回数据结构不识别或状态异常';
    return { ok, records: records || [], total, current, size, errorMsg };
}

/**
 * 拉取指定表的示例数据（后端强制锁定第 1 页最多前 3 条，默认 skipCount: true 跳过大表 COUNT）
 * @param {string} tableName - 精确单表名
 * @param {{ force?: boolean }} [options]
 * @returns {Promise<{ rows: Array<Object>, fetchedAt: number }>}
 */
async function fetchTableSampleData(tableName, { force = false } = {}) {
    const conv = getCurrentConversation();
    const dbId = conv?.dbId || '';

    if (!force && conv && dbId) {
        const cached = getCachedTableSample(conv, dbId, tableName);
        if (cached) {
            sampleErrorMap.delete(tableName);
            return cached;
        }
    }

    const apiBase = resolveDbTableApiUrl();
    if (!apiBase) {
        throw new Error('未配置全局数据库接口，且未检测到可用的 API 端点');
    }
    if (!pageState.dbConnStr) {
        throw new Error('未检测到有效的数据库连接，请先选择或配置数据库');
    }

    sampleLoadingSet.add(tableName);
    sampleErrorMap.delete(tableName);
    if (modal) renderSelectedTables();

    try {
        const requestBody = {
            database: pageState.dbConnStr,
            tableName,
            isSelectTableData: true,
            pageNum: 1,
            pageSize: SAMPLE_MAX_ROWS,
            skipCount: true
        };

        const resp = await fetch(apiBase, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(requestBody)
        });

        if (!resp.ok) {
            throw new Error(`HTTP 状态码异常: ${resp.status} (${resp.statusText})`);
        }

        const data = await resp.json();
        const parsed = parseTableApiResponse(data, 1, SAMPLE_MAX_ROWS);
        if (!parsed.ok) {
            throw new Error(parsed.errorMsg);
        }

        const entry = {
            rows: parsed.records.slice(0, SAMPLE_MAX_ROWS),
            fetchedAt: Date.now()
        };

        if (conv && dbId) {
            if (!conv.dbTableSamples) conv.dbTableSamples = {};
            conv.dbTableSamples[getTableSampleKey(dbId, tableName)] = entry;
        }

        return entry;
    } catch (err) {
        sampleErrorMap.set(tableName, err.message || '拉取失败');
        throw err;
    } finally {
        sampleLoadingSet.delete(tableName);
        if (modal) renderSelectedTables();
    }
}

// --- UI Rendering Functions ---

function renderSelectedTables() {
    const selectedDiv = modal.querySelector('#table-choose-selected');
    const countSpan = modal.querySelector('#selected-table-count');
    const toggleAllBtn = modal.querySelector('#toggle-all-samples-btn');
    countSpan.textContent = selectedTables.length;

    if (toggleAllBtn) {
        if (selectedTables.length === 0) {
            toggleAllBtn.style.display = 'none';
        } else {
            toggleAllBtn.style.display = 'inline-flex';
            const allChecked = selectedTables.every(t => sampleSelectedTables.includes(t));
            toggleAllBtn.textContent = allChecked ? '取消全部样例' : '全部附带样例';
            toggleAllBtn.dataset.mode = allChecked ? 'uncheck' : 'check';
        }
    }

    if (selectedTables.length === 0) {
        selectedDiv.innerHTML = '<div class="empty-placeholder">暂未选择</div>';
        return;
    }

    const conv = getCurrentConversation();
    const dbId = conv?.dbId || '';

    selectedDiv.innerHTML = '';
    selectedTables.forEach(tableName => {
        const isSampleChecked = sampleSelectedTables.includes(tableName);
        const isLoading = sampleLoadingSet.has(tableName);
        const errMsg = sampleErrorMap.get(tableName) || '';
        const cached = (conv && dbId) ? getCachedTableSample(conv, dbId, tableName) : null;

        const card = document.createElement('div');
        card.className = 'selected-table-item';
        card.dataset.tableName = tableName;

        // 第一行：表名 + 预览/移除操作按钮
        const topRow = document.createElement('div');
        topRow.className = 'selected-table-top';

        const nameSpan = document.createElement('span');
        nameSpan.className = 'selected-table-name';
        nameSpan.textContent = tableName;
        nameSpan.title = tableName;

        const actionGroup = document.createElement('div');
        actionGroup.className = 'selected-table-actions';

        const previewBtn = document.createElement('button');
        previewBtn.type = 'button';
        previewBtn.className = 'selected-icon-btn preview-sample-btn';
        previewBtn.title = '查看表结构与样例数据';
        previewBtn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>';

        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'selected-icon-btn remove-btn';
        removeBtn.title = '移除该表';
        removeBtn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';

        actionGroup.append(previewBtn, removeBtn);
        topRow.append(nameSpan, actionGroup);

        // 第二行：附带3行样例开关 + 状态徽章 + 刷新按钮
        const bottomRow = document.createElement('div');
        bottomRow.className = 'selected-table-bottom';

        const toggleLabel = document.createElement('label');
        toggleLabel.className = 'sample-toggle-label';

        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.className = 'sample-toggle-cb';
        cb.checked = isSampleChecked;
        cb.disabled = isLoading;

        const cbText = document.createElement('span');
        cbText.textContent = '附带样例(3行)';
        toggleLabel.append(cb, cbText);

        const rightMeta = document.createElement('div');
        rightMeta.className = 'sample-meta-group';

        if (isLoading) {
            const badge = document.createElement('span');
            badge.className = 'sample-status-badge is-loading';
            badge.textContent = '拉取中...';
            rightMeta.appendChild(badge);
        } else if (errMsg) {
            const badge = document.createElement('span');
            badge.className = 'sample-status-badge is-error';
            badge.textContent = '拉取失败';
            badge.title = errMsg;
            rightMeta.appendChild(badge);
        } else if (isSampleChecked && cached) {
            const badge = document.createElement('span');
            badge.className = 'sample-status-badge is-ok';
            badge.textContent = cached.rows.length > 0 ? `已缓存 ${cached.rows.length} 行` : '空表 (0行)';
            rightMeta.appendChild(badge);
        }

        if (isSampleChecked && !isLoading) {
            const refreshBtn = document.createElement('button');
            refreshBtn.type = 'button';
            refreshBtn.className = 'selected-icon-btn refresh-sample-btn';
            refreshBtn.title = '重新拉取最新3行样例';
            refreshBtn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg>';
            rightMeta.appendChild(refreshBtn);
        }

        bottomRow.append(toggleLabel, rightMeta);
        card.append(topRow, bottomRow);
        selectedDiv.appendChild(card);
    });
}

function renderTableList(records, total, current, size) {
    const listContainer = modal.querySelector('#table-list-container');

    if (!records || records.length === 0) {
        listContainer.innerHTML = '<div class="empty-placeholder">暂无数据</div>';
        renderPagination(0, 1, size);
        return;
    }

    const table = document.createElement('table');
    table.className = 'table-choose-table';

    table.innerHTML = `
        <tbody>
            ${records.filter(row => row).map((row, index) => {
        const isChecked = selectedTables.includes(row.tableName);
        return `
                    <tr data-table-name="${row.tableName}" data-index="${index}" class="table-row-clickable">
                        <td class="col-checkbox"><input type="checkbox" data-table-name="${row.tableName}" data-index="${index}" ${isChecked ? 'checked' : ''}></td>
                        <td class="col-name">${row.tableName}</td>
                        <td class="col-comment">${row.tableComment || ''}</td>
                        <td class="col-structure"><button class="view-struct-btn pagination-btn" data-index="${index}" style="padding: 2px 6px; font-size: 12px;">查看</button></td>
                    </tr>
                `;
    }).join('')}
        </tbody>
    `;
    listContainer.innerHTML = '';
    listContainer.appendChild(table);

    renderPagination(total, current, size);
}

function renderPagination(total, current, size) {
    const pageDiv = modal.querySelector('#table-choose-pagination');
    const pageCount = Math.ceil(total / size);
    pageDiv.innerHTML = '';

    if (total === 0) {
        pageDiv.innerHTML = '<span class="total-count">共 0 条</span>';
        return;
    }

    if (pageCount <= 1 && total > 0) {
        pageDiv.innerHTML = `<span class="total-count">共 ${total} 条</span>`;
        return;
    }

    let html = `
        <button data-page="1" class="pagination-btn" ${current === 1 ? 'disabled' : ''}>首页</button>
        <button data-page="${current - 1}" class="pagination-btn" ${current === 1 ? 'disabled' : ''}>上一页</button>
        <span class="page-info">第 ${current} / ${pageCount} 页</span>
        <button data-page="${current + 1}" class="pagination-btn" ${current === pageCount ? 'disabled' : ''}>下一页</button>
        <button data-page="${pageCount}" class="pagination-btn" ${current === pageCount ? 'disabled' : ''}>尾页</button>
        <span class="total-count">共 ${total} 条</span>
    `;

    pageDiv.innerHTML = html;
    pageDiv.querySelectorAll('.pagination-btn').forEach(btn => {
        btn.onclick = () => {
            if (!btn.disabled) {
                loadTablePage(Number(btn.getAttribute('data-page')));
            }
        };
    });
}

// --- API Call ---

// — 为什么这么写 —
// 1. 全局接口独立性：拉取数据库表结构的后端接口与当前会话绑定的大模型 API 属于不同职责服务。
//    优先读取 state.appSettings.dbTableFetchUrl，彻底解绑会话上下文，杜绝无会话或预设模型下的短路误杀。
// 2. 健壮回退：未配置全局接口时，回退至当前会话 API 或全局下拉框选中的 API，并同时在 state.apiEndpoints 与 API_PRESETS 中安全查找。
// 3. 兼容多种后端分页数据格式 (status 100/200, code 200/0, records/data 等)。
async function loadTablePage(page) {
    pageState.pageNum = page;
    const listContainer = modal.querySelector('#table-list-container');
    listContainer.innerHTML = '<div class="empty-placeholder">加载中...</div>';

    try {
        // 1. 解析后端接口地址（优先全局接口，回退会话/选中 API）
        const apiBase = resolveDbTableApiUrl();
        if (!apiBase) {
            listContainer.innerHTML = '<div class="error-placeholder">未配置全局数据库接口，且未检测到可用的 API 端点</div>';
            return;
        }

        // 2. 校验数据库连接字符串
        if (!pageState.dbConnStr) {
            listContainer.innerHTML = '<div class="error-placeholder">未检测到有效的数据库连接，请先选择或配置数据库</div>';
            return;
        }

        const requestBody = {
            database: pageState.dbConnStr,
            pageNum: pageState.pageNum,
            pageSize: pageState.pageSize,
            tableName: pageState.tableName,
            isSelectCreateTable: true // 强制获取表结构
        };

        const resp = await fetch(apiBase, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(requestBody)
        });

        if (!resp.ok) {
            throw new Error(`HTTP 状态码异常: ${resp.status} (${resp.statusText})`);
        }

        const data = await resp.json();

        // 3. 兼容常见后端多形态数据结构
        const { ok: isSuccess, records, total, current, size } = parseTableApiResponse(data, page, pageState.pageSize);

        if (isSuccess) {
            currentPageRecords = records; // 缓存数据

            // 自动更新已选表的结构信息（如果有）
            const conv = getCurrentConversation();
            if (conv && selectedTables.length > 0) {
                if (!conv.dbTableInfos) conv.dbTableInfos = {};
                currentPageRecords.forEach(record => {
                    if (record && record.tableName && selectedTables.includes(record.tableName)) {
                        conv.dbTableInfos[record.tableName] = record.tableInfo;
                    }
                });
            }

            renderTableList(records, total, current, size);
        } else {
            const errorMessage = data?.msg || data?.message || data?.error || '返回数据格式不符合预期';
            listContainer.innerHTML = `<div class="error-placeholder">加载失败: ${errorMessage}</div>`;
        }
    } catch (e) {
        listContainer.innerHTML = `<div class="error-placeholder">请求出错: ${e.message}</div>`;
    }
}

// --- Modal Creation and Event Handling ---

function injectStyles() {
    const styleId = 'table-choose-modal-styles';
    if (document.getElementById(styleId)) return;

    const style = document.createElement('style');
    style.id = styleId;
    style.innerHTML = `
        .table-choose-modal-body { 
            width: 80vw; 
            max-width: 1200px; 
            height: 80vh; 
            display: flex; 
            flex-direction: column; 
            padding: 20px; 
            box-sizing: border-box; 
            background: var(--bg-medium); /* 乌鸦：适配深色模式 */
            color: var(--text-primary);
            border-radius: var(--radius-lg);
            box-shadow: var(--shadow-lg);
        }
        
        .table-choose-header-row { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 14px; flex-shrink: 0; flex-wrap: wrap; }
        .table-choose-header-row h3, .table-choose-header-row h4 { margin: 0; color: var(--text-primary); }
        .table-choose-header-left { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; min-width: 0; }
        .current-db-badge {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            padding: 3px 10px;
            border-radius: 999px;
            font-size: 12.5px;
            color: var(--accent-blue);
            background: rgba(59, 130, 246, 0.1);
            border: 1px solid rgba(59, 130, 246, 0.3);
            max-width: 460px;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .switch-db-btn {
            display: inline-flex;
            align-items: center;
            gap: 5px;
            padding: 5px 11px;
            font-size: 12.5px;
            border-radius: 6px;
            border: 1px solid var(--border-color);
            background: var(--bg-light);
            color: var(--text-primary);
            cursor: pointer;
            transition: all 0.15s ease;
            flex-shrink: 0;
        }
        .switch-db-btn:hover {
            border-color: var(--accent-blue);
            color: var(--accent-blue);
            background: var(--bg-deep);
        }

        .table-choose-main-content { display:flex; flex:1; gap:16px; overflow:hidden; }
        
        .table-list-panel { flex: 2; display: flex; flex-direction: column; overflow: hidden; }
        .table-list-search { display: flex; gap: 8px; padding-bottom: 10px; }
        .search-input-wrapper { position: relative; flex: 1; display: flex; }
        
        .table-choose-search-input { 
            flex: 1; 
            padding: 6px 28px 6px 10px; 
            border: 1px solid var(--border-color); /* 乌鸦：变量 */
            border-radius: 4px; 
            background: var(--bg-light); /* 乌鸦：变量 */
            color: var(--text-primary);
        }
        
        .clear-search-btn { position: absolute; right: 5px; top: 50%; transform: translateY(-50%); background: none; border: none; cursor: pointer; font-size: 18px; color: var(--text-secondary); padding: 0 5px; display: none; }
        
        .search-btn { padding: 5px 12px; }
        
        .table-list-content { 
            border: 1px solid var(--border-color); /* 乌鸦：变量 */
            border-radius: 4px; 
            overflow: hidden; 
            display: flex; 
            flex-direction: column; 
            flex: 1; 
            background: var(--bg-light); 
        }
        
        .table-list-header { 
            flex-shrink: 0; 
            background: var(--bg-deep); /* 乌鸦：表头用深一点的背景 */
            border-bottom: 1px solid var(--border-color);
        }
        
        .table-list-header table, .table-choose-table { width: 100%; table-layout: fixed; border-collapse: collapse; color: var(--text-primary); }
        #table-list-container { overflow-y: auto; flex: 1; }
        
        .table-list-header th, .table-choose-table td { 
            padding: 8px 12px; 
            text-align: left; 
            overflow: hidden; 
            text-overflow: ellipsis; 
            white-space: nowrap; 
            color: var(--text-primary);
        }
        
        .table-choose-table td { border-bottom: 1px solid var(--border-color); }
        .table-choose-table tr:last-child td { border-bottom: none; }
        
        /* 乌鸦：表格行悬停高亮 */
        .table-choose-table tr:hover td { background-color: var(--bg-deep); }
        
        .col-checkbox { width: 50px; text-align: center; }
        .col-name { width: 35%; }
        .col-comment { width: 40%; color: var(--text-secondary); }
        .col-structure { width: 15%; text-align: center; }

        .right-panel { flex: 1.25; min-width: 280px; display:flex; flex-direction:column; overflow:hidden; }

        .selected-panel-header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            padding-bottom: 10px;
            flex-shrink: 0;
        }
        .selected-panel-header h4 { margin: 0; font-size: 0.95rem; color: var(--text-primary); }

        .toggle-all-samples-btn {
            display: none;
            align-items: center;
            padding: 3px 9px;
            font-size: 12px;
            border-radius: 4px;
            border: 1px solid var(--border-color);
            background: var(--bg-light);
            color: var(--text-primary);
            cursor: pointer;
            transition: all 0.15s ease;
        }
        .toggle-all-samples-btn:hover {
            border-color: var(--accent-blue);
            color: var(--accent-blue);
        }
        
        #table-choose-selected { 
            overflow-y:auto; 
            flex:1; 
            border: 1px solid var(--border-color); 
            border-radius:4px; 
            padding:8px; 
            background: var(--bg-light); 
        }
        
        .selected-table-item { 
            display: flex; 
            flex-direction: column;
            gap: 6px;
            padding: 8px 10px; 
            border-radius: 6px; 
            background: var(--bg-deep); /* 乌鸦：选中项用深色底 */
            margin-bottom: 7px; 
            color: var(--text-primary);
            border: 1px solid var(--border-color);
        }
        .selected-table-top {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 6px;
        }
        .selected-table-name {
            font-weight: 600;
            font-size: 0.88rem;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            min-width: 0;
            flex: 1;
        }
        .selected-table-actions {
            display: inline-flex;
            align-items: center;
            gap: 2px;
            flex-shrink: 0;
        }
        .selected-icon-btn {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            width: 24px;
            height: 24px;
            border: none;
            border-radius: 4px;
            background: transparent;
            color: var(--text-secondary);
            cursor: pointer;
            padding: 0;
            transition: background-color 0.15s ease, color 0.15s ease;
        }
        .selected-icon-btn:hover {
            background: rgba(128, 128, 128, 0.16);
            color: var(--accent-blue);
        }
        .selected-icon-btn.remove-btn:hover {
            color: var(--accent-red);
        }
        .selected-table-bottom {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 6px;
            padding-top: 5px;
            border-top: 1px dashed var(--border-color);
            font-size: 12px;
        }
        .sample-toggle-label {
            display: inline-flex;
            align-items: center;
            gap: 5px;
            cursor: pointer;
            color: var(--text-secondary);
            user-select: none;
        }
        .sample-toggle-label input[type="checkbox"] {
            margin: 0;
            accent-color: var(--accent-blue);
            cursor: pointer;
        }
        .sample-meta-group {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            flex-shrink: 0;
        }
        .sample-status-badge {
            font-size: 11px;
            padding: 1px 6px;
            border-radius: 999px;
            border: 1px solid var(--border-color);
            color: var(--text-secondary);
            background: rgba(128, 128, 128, 0.1);
        }
        .sample-status-badge.is-ok {
            color: var(--accent-blue);
            border-color: rgba(59, 130, 246, 0.35);
            background: rgba(59, 130, 246, 0.1);
        }
        .sample-status-badge.is-error {
            color: var(--accent-red);
            border-color: rgba(239, 68, 68, 0.35);
            background: rgba(239, 68, 68, 0.1);
        }
        .sample-status-badge.is-loading {
            color: #f59e0b;
            border-color: rgba(245, 158, 11, 0.35);
            background: rgba(245, 158, 11, 0.1);
        }
        .sample-preview-toolbar {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
            padding: 10px 14px;
            border-bottom: 1px solid var(--border-color);
            font-size: 12px;
            color: var(--text-secondary);
        }
        .sample-preview-scroll {
            overflow: auto;
            max-height: calc(100% - 45px);
        }
        .sample-data-table {
            width: 100%;
            border-collapse: collapse;
            font-size: 12.5px;
        }
        .sample-data-table th,
        .sample-data-table td {
            padding: 7px 10px;
            border-bottom: 1px solid var(--border-color);
            border-right: 1px solid var(--border-color);
            text-align: left;
            max-width: 260px;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            color: var(--text-primary);
        }
        .sample-data-table th {
            position: sticky;
            top: 0;
            background: var(--bg-deep);
            font-weight: 600;
            z-index: 1;
        }
        .sample-data-table td:last-child,
        .sample-data-table th:last-child {
            border-right: none;
        }
        .sample-data-table tbody tr:hover td {
            background: rgba(128, 128, 128, 0.08);
        }
        
        .table-choose-footer { display:flex; justify-content:space-between; align-items:center; margin-top:12px; flex-shrink:0; color: var(--text-primary); }
        
        /* 乌鸦：分页和操作按钮 */
        .pagination-btn, #table-choose-confirm, #table-choose-cancel, .search-btn { 
            padding: 5px 12px; 
            border-radius: 4px; 
            border: 1px solid var(--border-color); 
            cursor: pointer; 
            background: var(--bg-light); 
            color: var(--text-primary);
            transition: all 0.2s ease;
        }
        
        .pagination-btn:hover:not(:disabled), #table-choose-cancel:hover {
            background: var(--bg-deep);
            border-color: var(--accent-blue);
            color: var(--accent-blue);
        }

        .pagination-btn:disabled { opacity: 0.5; cursor: not-allowed; background: var(--bg-deep); }
        
        #table-choose-confirm, .search-btn { 
            background: var(--accent-blue); 
            color: white; 
            border-color: var(--accent-blue); 
        }
        
        #table-choose-confirm:hover, .search-btn:hover {
            background: var(--accent-blue-hover);
            border-color: var(--accent-blue-hover);
        }
        
        .empty-placeholder, .error-placeholder { text-align: center; color: var(--text-secondary); padding-top: 20px; }
        .error-placeholder { color: var(--accent-red); }
        .page-info { margin: 0 8px; color: var(--text-secondary); }
        .total-count { margin-left: 16px; color: var(--text-tertiary); }
        
        /* 乌鸦：下拉框适配 */
        #table-page-size {
            background: var(--bg-light);
            color: var(--text-primary);
            border: 1px solid var(--border-color);
        }
    `;
    document.head.appendChild(style);
}

function createModal() {
    if (document.getElementById('table-choose-modal')) return;

    injectStyles();

    const modalElement = document.createElement('div');
    modalElement.id = 'table-choose-modal';
    modalElement.className = 'modal';
    modalElement.innerHTML = `
        <div class="modal-body table-choose-modal-body">
            <div class="table-choose-header-row">
                <div class="table-choose-header-left">
                    <h3>选择数据库表</h3>
                    <span id="table-choose-current-db" class="current-db-badge" style="display: none;"></span>
                </div>
                <button type="button" id="table-choose-switch-db-btn" class="switch-db-btn" title="返回重新选择数据库">
                    <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"></polyline></svg>
                    切换数据库
                </button>
            </div>

            <div class="table-choose-main-content">
                <!-- Left Panel -->
                <div class="table-list-panel">
                    <div class="table-list-search">
                        <div class="search-input-wrapper">
                            <input type="text" id="table-search-input" class="table-choose-search-input" placeholder="输入表名..." maxlength="50">
                            <button id="clear-search-btn" class="clear-search-btn" title="清空">&times;</button>
                        </div>
                        <button id="table-search-btn" class="search-btn">搜索</button>
                    </div>
                    <div class="table-list-content">
                        <div class="table-list-header">
                            <table>
                                <thead>
                                    <tr>
                                        <th class="col-checkbox"></th>
                                        <th class="col-name">表名</th>
                                        <th class="col-comment">注释</th>
                                        <th class="col-structure">表结构</th>
                                    </tr>
                                </thead>
                            </table>
                        </div>
                        <div id="table-list-container"></div>
                    </div>
                </div>
                <!-- Right Panel -->
                <div class="right-panel">
                    <div class="selected-panel-header">
                        <h4>已选择 (<span id="selected-table-count">0</span>)</h4>
                        <button type="button" id="toggle-all-samples-btn" class="toggle-all-samples-btn">全部附带样例</button>
                    </div>
                    <div id="table-choose-selected"></div>
                </div>
            </div>

            <!-- Footer -->
            <div class="table-choose-footer">
                <div style="display:flex;align-items:center;gap:8px;">
                    <span>每页显示:</span>
                    <select id="table-page-size" style="padding:4px;border-radius:4px;">
                        <option value="20">20条</option>
                        <option value="50">50条</option>
                        <option value="100">100条</option>
                    </select>
                </div>
                <div id="table-choose-pagination"></div>
                <div style="display:flex;gap:8px;">
                    <button id="table-choose-confirm">确定</button>
                    <button id="table-choose-cancel">关闭</button>
                </div>
            </div>
        </div>
    `;
    document.body.appendChild(modalElement);
    modal = modalElement;

    // --- Bind events only once ---
    const searchInput = modal.querySelector('#table-search-input');
    const searchBtn = modal.querySelector('#table-search-btn');
    const clearSearchBtn = modal.querySelector('#clear-search-btn');

    function performSearch() {
        pageState.tableName = searchInput.value.trim();
        loadTablePage(1);
    }

    searchInput.addEventListener('input', () => {
        clearSearchBtn.style.display = searchInput.value ? 'block' : 'none';
    });

    clearSearchBtn.addEventListener('click', () => {
        searchInput.value = '';
        clearSearchBtn.style.display = 'none';
        performSearch();
        searchInput.focus();
    });

    searchBtn.addEventListener('click', performSearch);
    searchInput.addEventListener('keyup', (e) => {
        if (e.key === 'Enter') {
            performSearch();
        }
    });

    modal.querySelector('#table-page-size').addEventListener('change', function (e) {
        pageState.pageSize = parseInt(e.target.value);
        loadTablePage(1);
    });

    modal.querySelector('#table-choose-cancel').onclick = () => {
        modal.style.display = 'none';
        if (window.updateAllDynamicUI) {
            window.updateAllDynamicUI();
        }
    };

    modal.querySelector('#table-choose-switch-db-btn').onclick = () => {
        modal.style.display = 'none';
        if (typeof onSwitchDbCallback === 'function') {
            onSwitchDbCallback();
        }
    };

    modal.querySelector('#table-choose-confirm').onclick = async () => {
        const conv = getCurrentConversation();
        if (conv && conv.dbId) {
            if (!conv.dbSelections) {
                conv.dbSelections = {};
            }
            if (!conv.dbSampleSelections) {
                conv.dbSampleSelections = {};
            }
            conv.dbSelections[conv.dbId] = [...selectedTables];
            // 仅保留仍在已选表中的样例勾选，避免残留僵尸项
            conv.dbSampleSelections[conv.dbId] = sampleSelectedTables.filter(t => selectedTables.includes(t));
            console.log(`已选数据表已保存到当前会话 ${conv.id} 的数据库 ${conv.dbId} 下:`, conv.dbSelections[conv.dbId], '附带样例:', conv.dbSampleSelections[conv.dbId]);

            // 关键修复：立即保存状态
            if (window.saveToLocalStorage) {
                await window.saveToLocalStorage();
            }
        }
        modal.style.display = 'none';
        if (window.updateAllDynamicUI) {
            window.updateAllDynamicUI();
        }
    };

    // 一键全部附带/取消样例数据
    modal.querySelector('#toggle-all-samples-btn').addEventListener('click', async (e) => {
        const mode = e.currentTarget.dataset.mode;
        if (mode === 'uncheck') {
            sampleSelectedTables = [];
            renderSelectedTables();
            return;
        }
        const targets = selectedTables.filter(t => !sampleSelectedTables.includes(t));
        for (const tableName of targets) {
            if (!sampleSelectedTables.includes(tableName)) {
                sampleSelectedTables.push(tableName);
            }
            try {
                await fetchTableSampleData(tableName);
            } catch (err) {
                const idx = sampleSelectedTables.indexOf(tableName);
                if (idx > -1) sampleSelectedTables.splice(idx, 1);
                notify.error(`表 ${tableName} 样例拉取失败: ${err.message}`);
            }
        }
        renderSelectedTables();
    });

    // 右栏已选表点击事件（移除 / 预览样例 / 刷新样例）
    modal.querySelector('#table-choose-selected').addEventListener('click', async (e) => {
        const item = e.target.closest('.selected-table-item');
        if (!item) return;
        const tableName = item.dataset.tableName;

        if (e.target.closest('.remove-btn')) {
            const index = selectedTables.indexOf(tableName);
            if (index > -1) selectedTables.splice(index, 1);
            const sIdx = sampleSelectedTables.indexOf(tableName);
            if (sIdx > -1) sampleSelectedTables.splice(sIdx, 1);
            renderSelectedTables();
            const checkbox = modal.querySelector(`#table-list-container input[data-table-name="${tableName}"]`);
            if (checkbox) checkbox.checked = false;
            return;
        }

        if (e.target.closest('.preview-sample-btn')) {
            const conv = getCurrentConversation();
            const matchedRecord = currentPageRecords.find(r => r && r.tableName === tableName);
            const info = matchedRecord?.tableInfo || conv?.dbTableInfos?.[tableName] || '暂无结构信息';
            showStructureDetail(tableName, info, { initialTab: 'sample' });
            return;
        }

        if (e.target.closest('.refresh-sample-btn')) {
            try {
                const entry = await fetchTableSampleData(tableName, { force: true });
                notify.success(`已刷新 ${tableName} 样例数据（${entry.rows.length} 行）`);
            } catch (err) {
                notify.error(`刷新 ${tableName} 样例失败: ${err.message}`);
            }
        }
    });

    // 右栏「附带样例(3行)」复选框切换（方案1：勾选时立刻拉取并缓存）
    modal.querySelector('#table-choose-selected').addEventListener('change', async (e) => {
        if (!e.target.classList.contains('sample-toggle-cb')) return;
        const item = e.target.closest('.selected-table-item');
        if (!item) return;
        const tableName = item.dataset.tableName;

        if (e.target.checked) {
            if (!sampleSelectedTables.includes(tableName)) {
                sampleSelectedTables.push(tableName);
            }
            try {
                const entry = await fetchTableSampleData(tableName);
                if (entry.rows.length === 0) {
                    notify.info(`表 ${tableName} 当前暂无数据（0 行）`);
                }
            } catch (err) {
                // 拉取失败自动回退勾选，避免发送时无数据误导
                const idx = sampleSelectedTables.indexOf(tableName);
                if (idx > -1) sampleSelectedTables.splice(idx, 1);
                notify.error(`拉取 ${tableName} 样例数据失败: ${err.message}`);
                renderSelectedTables();
            }
        } else {
            const idx = sampleSelectedTables.indexOf(tableName);
            if (idx > -1) sampleSelectedTables.splice(idx, 1);
            sampleErrorMap.delete(tableName);
            renderSelectedTables();
        }
    });

    modal.querySelector('#table-list-container').addEventListener('change', e => {
        if (e.target.type === 'checkbox') {
            const tableName = e.target.dataset.tableName;
            if (e.target.checked) {
                if (!selectedTables.includes(tableName)) selectedTables.push(tableName);

                // 乌鸦：保存表结构到会话对象
                const index = parseInt(e.target.dataset.index);
                if (!isNaN(index) && currentPageRecords[index]) {
                    const conv = getCurrentConversation();
                    if (conv) {
                        if (!conv.dbTableInfos) conv.dbTableInfos = {};
                        conv.dbTableInfos[tableName] = currentPageRecords[index].tableInfo;
                    }
                }
            } else {
                const index = selectedTables.indexOf(tableName);
                if (index > -1) selectedTables.splice(index, 1);
                const sIdx = sampleSelectedTables.indexOf(tableName);
                if (sIdx > -1) sampleSelectedTables.splice(sIdx, 1);
            }
            renderSelectedTables();
        }
    });

    modal.querySelector('#table-list-container').addEventListener('click', e => {
        // 乌鸦：处理查看表结构按钮
        if (e.target.classList.contains('view-struct-btn')) {
            e.stopPropagation(); // 阻止冒泡防止触发选中
            const index = parseInt(e.target.dataset.index);
            if (!isNaN(index) && currentPageRecords[index]) {
                const info = currentPageRecords[index].tableInfo || '暂无结构信息';
                showStructureDetail(currentPageRecords[index].tableName, info);
            }
            return;
        }

        // 如果点击的目标就是checkbox本身，则不执行任何操作，让默认行为和`change`事件处理
        if (e.target.tagName === 'INPUT' && e.target.type === 'checkbox') {
            return;
        }

        const row = e.target.closest('.table-row-clickable');
        if (row) {
            const checkbox = row.querySelector('input[type="checkbox"]');
            if (checkbox) {
                checkbox.checked = !checkbox.checked;
                // Manually trigger change event to update selection state
                checkbox.dispatchEvent(new Event('change', { bubbles: true }));
            }
        }
    });
}

function initModalState() {
    const conv = getCurrentConversation();
    const dbId = conv?.dbId;

    if (dbId && conv.dbSelections && Array.isArray(conv.dbSelections[dbId])) {
        selectedTables = [...conv.dbSelections[dbId]];
    } else {
        selectedTables = [];
    }

    if (dbId && conv.dbSampleSelections && Array.isArray(conv.dbSampleSelections[dbId])) {
        sampleSelectedTables = conv.dbSampleSelections[dbId].filter(t => selectedTables.includes(t));
    } else {
        sampleSelectedTables = [];
    }
    sampleLoadingSet.clear();
    sampleErrorMap.clear();

    pageState.dbConnStr = '';
    const currentDbBadge = modal.querySelector('#table-choose-current-db');
    if (conv && conv.dbId && window.state.dbConnections?.[conv.dbId]) {
        const db = window.state.dbConnections[conv.dbId];
        // 高斯数据库透传 schema，未填写时默认兜底 public；其他数据库保持原格式不变
        const schemaPart = db.type === 'gaussdb'
            ? `~schema=${(db.schema || '').trim() || 'public'}`
            : '';
        pageState.dbConnStr = `type=${db.type}~host=${db.host}~port=${db.port}~database=${db.database}~username=${db.username}~password=${db.password}${schemaPart}`;

        if (currentDbBadge) {
            const schemaLabel = db.type === 'gaussdb' ? `/${(db.schema || '').trim() || 'public'}` : '';
            const dbLabel = `${db.name || '未命名连接'} · ${db.type || 'mysql'}@${db.host || ''}${db.port ? ':' + db.port : ''}${db.database ? '/' + db.database : ''}${schemaLabel}`;
            currentDbBadge.innerHTML = '';
            const iconWrap = document.createElement('span');
            iconWrap.style.cssText = 'display:inline-flex;align-items:center;flex-shrink:0;';
            iconWrap.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"></ellipse><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"></path><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"></path></svg>';
            const textSpan = document.createElement('span');
            textSpan.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
            textSpan.textContent = dbLabel;
            currentDbBadge.append(iconWrap, textSpan);
            currentDbBadge.title = dbLabel;
            currentDbBadge.style.display = 'inline-flex';
        }
    } else if (currentDbBadge) {
        currentDbBadge.style.display = 'none';
    }

    const switchDbBtn = modal.querySelector('#table-choose-switch-db-btn');
    if (switchDbBtn) {
        switchDbBtn.style.display = typeof onSwitchDbCallback === 'function' ? 'inline-flex' : 'none';
    }

    const searchInput = modal.querySelector('#table-search-input');
    modal.querySelector('#table-page-size').value = pageState.pageSize.toString();
    searchInput.value = '';
    pageState.tableName = '';
    // Also reset clear button visibility
    modal.querySelector('#clear-search-btn').style.display = 'none';
}

export function showTableChooseModal(options = {}) {
    if (options && typeof options.onSwitchDb === 'function') {
        onSwitchDbCallback = options.onSwitchDb;
    }
    createModal();
    initModalState();

    modal.style.display = 'flex';

    renderSelectedTables();
    loadTablePage(1);
}

/**
 * 乌鸦：从 CREATE TABLE 语句中解析出字段信息
 * 支持 MySQL / PostgreSQL 等常见建表语法
 * @param {string} sql - 建表 SQL 语句
 * @returns {Array<{name: string, type: string, nullable: string, defaultVal: string, comment: string}>}
 */
function parseCreateTableSQL(sql) {
    const columns = [];
    if (!sql) return columns;

    // 乌鸦：匹配括号内的字段定义部分（第一个 '(' 到最后一个 ')' 之间）
    const bodyMatch = sql.match(/\((.+)\)/s);
    if (!bodyMatch) return columns;

    const body = bodyMatch[1];

    // 乌鸦：按行拆分，逐行解析字段定义
    const lines = body.split('\n');
    for (const line of lines) {
        const trimmed = line.trim().replace(/,\s*$/, ''); // 去掉末尾逗号

        // 乌鸦：跳过约束行（PRIMARY KEY, INDEX, UNIQUE, KEY, CONSTRAINT 等）
        if (/^(PRIMARY\s+KEY|UNIQUE|KEY|INDEX|CONSTRAINT|CHECK|FOREIGN)\b/i.test(trimmed)) {
            continue;
        }
        // 跳过空行和纯括号行
        if (!trimmed || trimmed === ')' || trimmed === '(') continue;

        // 乌鸦：匹配字段定义 —— 字段名（可能带反引号/双引号）+ 数据类型 + 修饰符
        const colMatch = trimmed.match(/^[`"']?(\w+)[`"']?\s+(\w+(?:\([^)]*\))?(?:\s+(?:unsigned|signed|zerofill))*)/i);
        if (!colMatch) continue;

        const name = colMatch[1];
        const type = colMatch[2];

        // 乌鸦：判断是否可空（NOT NULL 表示不可为空，默认可空）
        const nullable = /NOT\s+NULL/i.test(trimmed) ? 'NO' : 'YES';

        // 乌鸦：提取默认值
        let defaultVal = '';
        const defMatch = trimmed.match(/DEFAULT\s+('(?:[^'\\]|\\.)*'|\S+)/i);
        if (defMatch) {
            defaultVal = defMatch[1];
        }

        // 乌鸦：提取注释（COMMENT '...'）
        let comment = '';
        const commentMatch = trimmed.match(/COMMENT\s+'((?:[^'\\]|\\.)*)'/i);
        if (commentMatch) {
            comment = commentMatch[1].replace(/\\'/g, "'"); // 反转义
        }

        columns.push({ name, type, nullable, defaultVal, comment });
    }
    return columns;
}

/**
 * 乌鸦：HTML 转义工具函数，防 XSS
 * @param {string} str - 原始字符串
 * @returns {string} 转义后的安全字符串
 */
function escapeHtml(str) {
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/**
 * 乌鸦：注入表结构弹窗专用的页签样式（只注入一次）
 */
function injectStructStyles() {
    const styleId = 'table-struct-tab-styles';
    if (document.getElementById(styleId)) return;

    const style = document.createElement('style');
    style.id = styleId;
    style.innerHTML = `
        /* 乌鸦：表结构弹窗 - 页签容器 */
        .struct-tab-bar {
            display: flex;
            gap: 0;
            border-bottom: 1px solid var(--border-color);
            background: var(--bg-deep);
            flex-shrink: 0;
        }
        /* 乌鸦：单个页签按钮 */
        .struct-tab-btn {
            padding: 10px 20px;
            border: none;
            border-radius: 0;           /* 乌鸦：强制覆盖全局button圆角 */
            background: transparent;
            color: var(--text-secondary);
            cursor: pointer;
            font-size: 14px;
            border-bottom: 2px solid transparent;
            transition: color 0.2s ease, border-bottom-color 0.2s ease;
        }
        .struct-tab-btn:hover {
            color: var(--text-primary);
            background: transparent;    /* 乌鸦：确保hover时无背景 */
        }
        /* 乌鸦：激活状态的页签 —— 只有底部蓝线，无背景 */
        .struct-tab-btn.active {
            color: var(--accent-blue);
            border-bottom-color: var(--accent-blue);
            background: transparent;
            font-weight: 600;
        }
        /* 乌鸦：页签内容区 */
        .struct-tab-content {
            display: none;
            flex: 1;
            overflow: auto;
            background: var(--bg-light);
        }
        .struct-tab-content.active {
            display: block;
        }
        /* 乌鸦：字段信息表格样式 */
        .struct-field-table {
            width: 100%;
            border-collapse: collapse;
            font-size: 13px;
            color: var(--text-primary);
        }
        .struct-field-table thead {
            position: sticky;
            top: 0;
            z-index: 1;
        }
        .struct-field-table th {
            background: var(--bg-deep);
            padding: 10px 12px;
            text-align: left;
            font-weight: 600;
            border-bottom: 2px solid var(--border-color);
            white-space: nowrap;
        }
        .struct-field-table td {
            padding: 8px 12px;
            border-bottom: 1px solid var(--border-color);
            word-break: break-word;
        }
        .struct-field-table tbody tr:hover td {
            background: var(--bg-deep);
        }
        .struct-field-table tbody tr:last-child td {
            border-bottom: none;
        }
        /* 乌鸦：可空列标记颜色 */
        .struct-nullable-no {
            color: var(--accent-red, #e74c3c);
            font-weight: 600;
        }
        .struct-nullable-yes {
            color: var(--text-tertiary);
        }
    `;
    document.head.appendChild(style);
}

/**
 * 渲染示例数据表格 HTML（最多前 3 条，无翻页器）
 * @param {Array<Object>} rows
 * @returns {string}
 */
function buildSampleTableHtml(rows) {
    if (!Array.isArray(rows) || rows.length === 0) {
        return '<div class="empty-placeholder" style="padding: 28px 12px;">当前表暂无数据（0 行）</div>';
    }

    const colSet = new Set();
    rows.forEach(row => {
        if (row && typeof row === 'object' && !Array.isArray(row)) {
            Object.keys(row).forEach(k => colSet.add(k));
        }
    });
    const columns = Array.from(colSet);
    if (columns.length === 0) {
        return `<pre style="padding:14px;margin:0;white-space:pre-wrap;">${escapeHtml(JSON.stringify(rows, null, 2))}</pre>`;
    }

    const headerCells = columns.map(col => `<th>${escapeHtml(col)}</th>`).join('');
    const bodyRows = rows.map(row => {
        const tds = columns.map(col => {
            const rawVal = row ? row[col] : null;
            if (rawVal === null || rawVal === undefined) {
                return '<td><span style="color:var(--text-tertiary);font-style:italic;">NULL</span></td>';
            }
            const fullText = typeof rawVal === 'string' ? rawVal : JSON.stringify(rawVal);
            const displayVal = truncateSampleCell(rawVal);
            const displayText = typeof displayVal === 'string' ? displayVal : JSON.stringify(displayVal);
            return `<td title="${escapeHtml(fullText)}">${escapeHtml(displayText)}</td>`;
        }).join('');
        return `<tr>${tds}</tr>`;
    }).join('');

    return `
        <div class="sample-preview-scroll">
            <table class="sample-data-table">
                <thead><tr>${headerCells}</tr></thead>
                <tbody>${bodyRows}</tbody>
            </table>
        </div>
    `;
}

function showStructureDetail(tableName, content, options = {}) {
    const initialTab = options.initialTab || 'fields';

    // 移除旧的（如果存在）
    const old = document.getElementById('table-structure-modal');
    if (old) old.remove();

    // 乌鸦：注入页签样式
    injectStructStyles();

    // 乌鸦：解析建表SQL，提取字段信息
    const columns = parseCreateTableSQL(content);

    // 乌鸦：生成字段信息表格 HTML
    let tableHtml;
    if (columns.length > 0) {
        const rows = columns.map(col => `
            <tr>
                <td><code>${escapeHtml(col.name)}</code></td>
                <td><code>${escapeHtml(col.type)}</code></td>
                <td class="${col.nullable === 'NO' ? 'struct-nullable-no' : 'struct-nullable-yes'}">${col.nullable}</td>
                <td>${escapeHtml(col.defaultVal) || '<span style="color:var(--text-tertiary)">-</span>'}</td>
                <td>${escapeHtml(col.comment) || '<span style="color:var(--text-tertiary)">-</span>'}</td>
            </tr>
        `).join('');
        tableHtml = `
            <table class="struct-field-table">
                <thead>
                    <tr>
                        <th>字段名</th>
                        <th>类型</th>
                        <th>可空</th>
                        <th>默认值</th>
                        <th>注释</th>
                    </tr>
                </thead>
                <tbody>${rows}</tbody>
            </table>
        `;
    } else {
        // 乌鸦：解析失败兜底，直接展示原文
        tableHtml = `<div style="padding: 20px; text-align: center; color: var(--text-secondary);">无法解析字段信息，请查看「建表语句」页签</div>`;
    }

    // 乌鸦：对建表语句做 HTML 转义（防 XSS）
    const escaped = escapeHtml(content);
    const escapedTableName = escapeHtml(tableName);

    const div = document.createElement('div');
    div.id = 'table-structure-modal';
    div.style.cssText = `
        position: fixed; top: 0; left: 0; width: 100%; height: 100%;
        background: rgba(0,0,0,0.5); z-index: 10001;
        display: flex; align-items: center; justify-content: center;
    `;
    div.innerHTML = `
        <div style="
            background: var(--bg-medium); 
            color: var(--text-primary);
            width: 880px; max-width: 92vw; height: 80vh; 
            border-radius: 8px; display: flex; flex-direction: column;
            box-shadow: 0 4px 12px rgba(0,0,0,0.2);
        ">
            <div style="padding: 15px 15px 0; display: flex; justify-content: space-between; align-items: center;">
                <h3 style="margin:0;">表详情: ${escapedTableName}</h3>
                <button id="close-struct-btn" style="background:none; border:none; color:var(--text-primary); cursor:pointer; font-size:20px;">&times;</button>
            </div>
            <!-- 页签栏：字段信息 / 建表语句 / 数据样例(前3条) -->
            <div class="struct-tab-bar" style="margin-top: 10px;">
                <button class="struct-tab-btn" data-tab="fields">字段信息</button>
                <button class="struct-tab-btn" data-tab="ddl">建表语句</button>
                <button class="struct-tab-btn" data-tab="sample">数据样例 (最多前3条)</button>
            </div>
            <div class="struct-tab-content" data-tab-content="fields" style="padding: 0;">
                ${tableHtml}
            </div>
            <div class="struct-tab-content" data-tab-content="ddl" style="padding: 15px;">
                <pre style="margin:0; border-radius: 6px;"><code class="language-sql" style="white-space: pre-wrap; font-family: monospace;">${escaped}</code></pre>
            </div>
            <div class="struct-tab-content" data-tab-content="sample" style="padding: 0;">
                <div class="sample-preview-toolbar">
                    <span id="sample-preview-status">数据样例（最多前 3 条，超长字段自动截断至 200 字）</span>
                    <button type="button" id="sample-preview-refresh-btn" class="pagination-btn" style="padding: 3px 10px; font-size: 12px;">刷新样例</button>
                </div>
                <div id="sample-preview-body" style="flex:1; min-height:0;"></div>
            </div>
            <div style="padding: 10px 15px; border-top: 1px solid var(--border-color); text-align: right; flex-shrink: 0;">
                <button id="close-struct-btn-2" style="padding: 6px 16px; background: var(--accent-blue); color: white; border: none; border-radius: 4px; cursor: pointer;">关闭</button>
            </div>
        </div>
    `;
    document.body.appendChild(div);

    // 乌鸦：使用项目已有的 highlight.js 对 SQL 代码块进行语法高亮
    const codeBlock = div.querySelector('code.language-sql');
    if (codeBlock && typeof hljs !== 'undefined') {
        hljs.highlightElement(codeBlock);
    }

    const sampleBody = div.querySelector('#sample-preview-body');
    const sampleStatus = div.querySelector('#sample-preview-status');
    const sampleRefreshBtn = div.querySelector('#sample-preview-refresh-btn');
    let sampleLoadedOnce = false;

    const loadSamplePreview = async (force = false) => {
        sampleLoadedOnce = true;
        sampleBody.innerHTML = '<div class="empty-placeholder" style="padding: 28px 12px;">正在拉取数据样例...</div>';
        sampleRefreshBtn.disabled = true;
        try {
            const entry = await fetchTableSampleData(tableName, { force });
            sampleStatus.textContent = `数据样例（共展示 ${entry.rows.length} 条，后端锁定最多前 3 条；发送时超长字段截断至 200 字）`;
            sampleBody.innerHTML = buildSampleTableHtml(entry.rows);
        } catch (err) {
            sampleStatus.textContent = '数据样例拉取失败';
            sampleBody.innerHTML = `<div class="error-placeholder" style="padding: 28px 12px;">拉取失败：${escapeHtml(err.message)}</div>`;
        } finally {
            sampleRefreshBtn.disabled = false;
        }
    };

    sampleRefreshBtn.onclick = () => loadSamplePreview(true);

    const activateTab = (tabName) => {
        div.querySelectorAll('.struct-tab-btn').forEach(b => {
            b.classList.toggle('active', b.dataset.tab === tabName);
        });
        div.querySelectorAll('.struct-tab-content').forEach(c => {
            c.classList.toggle('active', c.dataset.tabContent === tabName);
        });
        if (tabName === 'sample' && !sampleLoadedOnce) {
            loadSamplePreview(false);
        }
    };

    // 页签切换逻辑
    div.querySelectorAll('.struct-tab-btn').forEach(btn => {
        btn.onclick = () => activateTab(btn.dataset.tab);
    });

    activateTab(initialTab);

    const close = () => div.remove();
    div.querySelector('#close-struct-btn').onclick = close;
    div.querySelector('#close-struct-btn-2').onclick = close;
    div.onclick = (e) => { if (e.target === div) close(); };
}
