/**
 * @file db-import-export.js
 * @description 数据库连接配置独立导入/导出模块
 *
 * 设计要点：
 * 1. 导出支持勾选连接范围、勾选是否包含全局接口地址（默认勾选）、勾选是否包含密码（默认勾选）；
 * 2. 导入支持解析本模块标准 JSON，并向后兼容全量备份包解压出的 dbConnections.json 及纯数组/字典；
 * 3. 连接冲突（同 ID / 同名）与全局接口覆盖均交由用户显式选择，不替用户静默覆写；
 * 4. 所有外部输入文本严格通过 textContent 渲染，彻底杜绝 XSS。
 */

import { state } from './state.js?v=temp';
import { dom } from './dom.js?v=temp';
import { saveAppSettings } from './utils.js?v=temp';
import { notify } from './ui-updater.js?v=temp';
import {
    saveDatabaseConnections,
    renderDatabaseConnections,
    getDbTypeName
} from './db-settings.js?v=temp';

/** 独立导出文件格式标识与版本 */
const DB_EXPORT_FORMAT = 'ruthless-db-config';
const DB_EXPORT_VERSION = 1;

/** 当前打开的弹窗清理函数，防止重复叠加 */
let activeModalCleanup = null;

/* -------------------------------------------------------------------------- */
/*                                 通用工具函数                                */
/* -------------------------------------------------------------------------- */

/**
 * 生成导出文件名时间戳（纯字符串拼接，不引入内联正则）
 * @returns {string} 如 2026-12-02_08-35-00
 */
function buildExportTimestamp() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

/**
 * 判断是否为普通对象
 * @param {*} value - 待检测值
 * @returns {boolean}
 */
function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 按 sort 顺序获取当前全部数据库连接数组
 * @returns {Array<Object>}
 */
function getSortedConnections() {
    const raw = state.dbConnections || {};
    return Object.values(raw)
        .filter(isPlainObject)
        .sort((a, b) => (a.sort || 0) - (b.sort || 0));
}

/**
 * 关闭当前打开的导入/导出弹窗
 */
function closeActiveModal() {
    if (typeof activeModalCleanup === 'function') {
        activeModalCleanup();
        activeModalCleanup = null;
    }
}

/**
 * 创建统一风格的弹窗骨架并挂载到 document.body
 * — 为什么这么写 —
 * 1. 动态挂载到 body 末尾，配合 z-index: 9995 稳压设置弹窗之上；
 * 2. 捕获阶段的 Escape 监听只关闭当前弹窗并 stopPropagation，避免把底层设置弹窗一并关掉。
 *
 * @param {Object} options - 弹窗配置
 * @param {string} options.title - 标题
 * @param {string} options.subtitle - 副标题
 * @param {string} options.iconSvg - Lucide SVG 图标字符串（静态内置）
 * @returns {{ overlay: HTMLElement, body: HTMLElement, footer: HTMLElement, close: Function }}
 */
function createModalShell({ title, subtitle, iconSvg }) {
    closeActiveModal();

    const overlay = document.createElement('div');
    overlay.className = 'db-io-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');

    const dialog = document.createElement('div');
    dialog.className = 'db-io-dialog';

    // 头部
    const header = document.createElement('div');
    header.className = 'db-io-header';

    const headerLeft = document.createElement('div');
    headerLeft.className = 'db-io-header-left';

    const iconWrap = document.createElement('span');
    iconWrap.className = 'db-io-header-icon';
    iconWrap.innerHTML = iconSvg;

    const titleWrap = document.createElement('div');
    const titleEl = document.createElement('h3');
    titleEl.className = 'db-io-title';
    titleEl.textContent = title;
    const subEl = document.createElement('p');
    subEl.className = 'db-io-subtitle';
    subEl.textContent = subtitle;
    titleWrap.append(titleEl, subEl);
    headerLeft.append(iconWrap, titleWrap);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'db-io-close-btn';
    closeBtn.title = '关闭';
    closeBtn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';

    header.append(headerLeft, closeBtn);

    const body = document.createElement('div');
    body.className = 'db-io-body';

    const footer = document.createElement('div');
    footer.className = 'db-io-footer';

    dialog.append(header, body, footer);
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);

    const handleKeyDown = (e) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            close();
        }
    };

    const close = () => {
        document.removeEventListener('keydown', handleKeyDown, true);
        if (overlay.parentNode) {
            overlay.parentNode.removeChild(overlay);
        }
        if (activeModalCleanup === close) {
            activeModalCleanup = null;
        }
    };

    closeBtn.addEventListener('click', close);
    overlay.addEventListener('click', (e) => {
        if (e.target === overlay) close();
    });
    document.addEventListener('keydown', handleKeyDown, true);

    activeModalCleanup = close;
    return { overlay, body, footer, close };
}

/**
 * 触发浏览器下载 JSON 文件
 * @param {Object} payload - 导出数据对象
 * @param {string} filename - 文件名
 */
function downloadJsonFile(payload, filename) {
    const jsonStr = JSON.stringify(payload, null, 2);
    const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * 规范化单条导入连接，剥离无关字段避免脏数据污染
 * @param {Object} raw - 原始连接对象
 * @param {number} index - 索引（用于兜底生成唯一 ID）
 * @returns {Object|null} 合法连接或 null
 */
function normalizeImportedConnection(raw, index) {
    if (!isPlainObject(raw)) return null;
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    const host = typeof raw.host === 'string' ? raw.host.trim() : '';
    if (!name && !host) return null;

    const id = (typeof raw.id === 'string' && raw.id.trim())
        ? raw.id.trim()
        : `db_import_${Date.now()}_${index}`;

    const port = raw.port !== undefined && raw.port !== null ? String(raw.port).trim() : '';

    const type = typeof raw.type === 'string' && raw.type.trim() ? raw.type.trim() : 'mysql';
    const rawSchema = typeof raw.schema === 'string' ? raw.schema.trim() : '';

    return {
        id,
        name: name || host,
        type,
        host,
        port,
        database: typeof raw.database === 'string' ? raw.database.trim() : '',
        schema: type === 'gaussdb' ? (rawSchema || 'public') : rawSchema,
        username: typeof raw.username === 'string' ? raw.username.trim() : '',
        password: typeof raw.password === 'string' ? raw.password : '',
        enabled: raw.enabled !== false,
        sort: typeof raw.sort === 'number' && Number.isFinite(raw.sort) ? raw.sort : (index + 1) * 10
    };
}

/**
 * 解析导入的 JSON 数据
 * 支持：
 * 1. 本模块标准格式：{ format: 'ruthless-db-config', connections: [...], includesGlobalUrl, globalDbTableUrl }
 * 2. 全量备份包解压的 dbConnections.json：{ items: { [id]: conn } }
 * 3. 纯连接数组或纯连接字典
 *
 * @param {*} parsed - JSON.parse 后的对象
 * @returns {{ connections: Array<Object>, skippedCount: number, hasGlobalUrl: boolean, globalDbTableUrl: string }}
 */
function parseImportedPayload(parsed) {
    let rawList = [];
    let hasGlobalUrl = false;
    let globalDbTableUrl = '';

    if (Array.isArray(parsed)) {
        rawList = parsed;
    } else if (isPlainObject(parsed)) {
        if (Array.isArray(parsed.connections)) {
            rawList = parsed.connections;
        } else if (isPlainObject(parsed.connections)) {
            rawList = Object.values(parsed.connections);
        } else if (isPlainObject(parsed.items)) {
            // 兼容全量备份解压出来的 modules/dbConnections.json
            rawList = Object.values(parsed.items);
        } else if (parsed.format !== DB_EXPORT_FORMAT) {
            // 兜底：尝试把顶层字典当作 { [id]: conn }
            const values = Object.values(parsed);
            if (values.length > 0 && values.every(v => isPlainObject(v) && ('host' in v || 'name' in v))) {
                rawList = values;
            }
        }

        if (parsed.includesGlobalUrl === true || typeof parsed.globalDbTableUrl === 'string') {
            hasGlobalUrl = true;
            globalDbTableUrl = typeof parsed.globalDbTableUrl === 'string' ? parsed.globalDbTableUrl.trim() : '';
        } else if (typeof parsed.dbTableFetchUrl === 'string') {
            hasGlobalUrl = true;
            globalDbTableUrl = parsed.dbTableFetchUrl.trim();
        }
    }

    const connections = [];
    let skippedCount = 0;
    rawList.forEach((item, idx) => {
        const norm = normalizeImportedConnection(item, idx);
        if (norm) {
            connections.push(norm);
        } else {
            skippedCount += 1;
        }
    });

    return { connections, skippedCount, hasGlobalUrl, globalDbTableUrl };
}

/**
 * 为重命名追加策略生成不重复的名称
 * @param {string} baseName - 原始名称
 * @param {Set<string>} usedNames - 当前已占用名称集合
 * @returns {string}
 */
function buildUniqueName(baseName, usedNames) {
    let candidate = `${baseName} (导入)`;
    if (!usedNames.has(candidate)) return candidate;
    let n = 2;
    while (usedNames.has(`${baseName} (导入 ${n})`)) {
        n += 1;
    }
    return `${baseName} (导入 ${n})`;
}

/**
 * 生成不重复的连接 ID
 * @param {Object} existingMap - 已有连接映射表
 * @returns {string}
 */
function buildUniqueId(existingMap) {
    let id = `db_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    while (existingMap[id]) {
        id = `db_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
    }
    return id;
}

/* -------------------------------------------------------------------------- */
/*                                   导出弹窗                                  */
/* -------------------------------------------------------------------------- */

/**
 * 打开数据库连接导出弹窗
 */
export function openDbExportModal() {
    const connections = getSortedConnections();
    const currentGlobalUrl = (state.appSettings?.dbTableFetchUrl || '').trim();

    const { body, footer, close } = createModalShell({
        title: '导出数据库连接配置',
        subtitle: '可勾选要导出的连接范围，以及是否包含全局接口地址与密码',
        iconSvg: '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>'
    });

    // 区块一：选择要导出的连接
    const listSection = document.createElement('div');
    listSection.className = 'db-io-section';

    const listHead = document.createElement('div');
    listHead.className = 'db-io-section-head';

    const selectAllLabel = document.createElement('label');
    selectAllLabel.className = 'db-io-check-label';
    const selectAllCb = document.createElement('input');
    selectAllCb.type = 'checkbox';
    selectAllCb.checked = connections.length > 0;
    selectAllCb.disabled = connections.length === 0;
    const selectAllSpan = document.createElement('span');
    selectAllSpan.className = 'db-io-section-title';
    selectAllSpan.textContent = '选择导出的数据库连接';
    selectAllLabel.append(selectAllCb, selectAllSpan);

    const countPill = document.createElement('span');
    countPill.className = 'db-io-count-pill';

    listHead.append(selectAllLabel, countPill);
    listSection.appendChild(listHead);

    const itemCheckboxes = [];
    if (connections.length === 0) {
        const emptyEl = document.createElement('p');
        emptyEl.className = 'db-io-empty';
        emptyEl.textContent = '当前暂无已保存的数据库连接，仍可单独导出全局接口地址。';
        listSection.appendChild(emptyEl);
    } else {
        const listWrap = document.createElement('div');
        listWrap.className = 'db-io-list';

        connections.forEach(conn => {
            const label = document.createElement('label');
            label.className = 'db-io-item';

            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = true;
            cb.dataset.id = conn.id;
            itemCheckboxes.push(cb);

            const info = document.createElement('div');
            info.className = 'db-io-item-info';

            const top = document.createElement('div');
            top.className = 'db-io-item-top';

            const nameEl = document.createElement('span');
            nameEl.className = 'db-io-item-name';
            nameEl.textContent = conn.name || '未命名连接';

            const typeBadge = document.createElement('span');
            typeBadge.className = 'db-io-badge db-io-badge-type';
            typeBadge.textContent = getDbTypeName(conn.type);

            top.append(nameEl, typeBadge);

            const meta = document.createElement('div');
            meta.className = 'db-io-item-meta';
            const hostPort = `${conn.host || ''}${conn.port ? ':' + conn.port : ''}`;
            meta.textContent = [
                hostPort,
                conn.database ? `库: ${conn.database}` : '',
                conn.type === 'gaussdb' ? `Schema: ${(conn.schema || '').trim() || 'public'}` : '',
                conn.username ? `用户: ${conn.username}` : ''
            ]
                .filter(Boolean)
                .join(' · ');

            info.append(top, meta);
            label.append(cb, info);
            listWrap.appendChild(label);
        });

        listSection.appendChild(listWrap);
    }

    // 区块二：导出附加选项
    const optSection = document.createElement('div');
    optSection.className = 'db-io-section';

    const optHead = document.createElement('div');
    optHead.className = 'db-io-section-head';
    const optTitle = document.createElement('span');
    optTitle.className = 'db-io-section-title';
    optTitle.textContent = '导出选项';
    optHead.appendChild(optTitle);

    const optList = document.createElement('div');
    optList.className = 'db-io-options';

    // 选项 1：包含全局接口地址（默认勾选）
    const globalRow = document.createElement('div');
    globalRow.className = 'db-io-option-row';
    const globalLabel = document.createElement('label');
    globalLabel.className = 'db-io-check-label';
    const includeGlobalCb = document.createElement('input');
    includeGlobalCb.type = 'checkbox';
    includeGlobalCb.checked = true;
    const globalText = document.createElement('span');
    globalText.textContent = '同时导出全局表接口地址';
    globalLabel.append(includeGlobalCb, globalText);

    const globalHint = document.createElement('p');
    globalHint.className = 'db-io-option-hint';
    globalHint.textContent = currentGlobalUrl
        ? `当前值：${currentGlobalUrl}`
        : '当前未自定义全局接口地址（导出为空字符串）';
    globalRow.append(globalLabel, globalHint);

    // 选项 2：包含密码（默认勾选）
    const pwdRow = document.createElement('div');
    pwdRow.className = 'db-io-option-row';
    const pwdLabel = document.createElement('label');
    pwdLabel.className = 'db-io-check-label';
    const includePwdCb = document.createElement('input');
    includePwdCb.type = 'checkbox';
    includePwdCb.checked = true;
    const pwdText = document.createElement('span');
    pwdText.textContent = '包含数据库连接密码';
    pwdLabel.append(includePwdCb, pwdText);

    const pwdHint = document.createElement('p');
    pwdHint.className = 'db-io-option-hint';
    pwdHint.textContent = '取消勾选后导出的连接密码将置空，适合分享配置给他人时避免泄露凭据';
    pwdRow.append(pwdLabel, pwdHint);

    optList.append(globalRow, pwdRow);
    optSection.append(optHead, optList);

    body.append(listSection, optSection);

    // 底部按钮
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'db-io-btn';
    cancelBtn.textContent = '取消';
    cancelBtn.addEventListener('click', close);

    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'db-io-btn db-io-btn-primary';
    confirmBtn.textContent = '导出 JSON';

    footer.append(cancelBtn, confirmBtn);

    // 同步勾选状态与按钮可用性
    const syncExportState = () => {
        const checkedCount = itemCheckboxes.filter(cb => cb.checked).length;
        countPill.textContent = `已选 ${checkedCount} / ${connections.length}`;
        if (connections.length > 0) {
            selectAllCb.checked = checkedCount === connections.length;
            selectAllCb.indeterminate = checkedCount > 0 && checkedCount < connections.length;
        }
        confirmBtn.disabled = checkedCount === 0 && !includeGlobalCb.checked;
    };

    selectAllCb.addEventListener('change', () => {
        const target = selectAllCb.checked;
        itemCheckboxes.forEach(cb => { cb.checked = target; });
        syncExportState();
    });

    itemCheckboxes.forEach(cb => cb.addEventListener('change', syncExportState));
    includeGlobalCb.addEventListener('change', syncExportState);
    syncExportState();

    confirmBtn.addEventListener('click', () => {
        const selectedIds = new Set(itemCheckboxes.filter(cb => cb.checked).map(cb => cb.dataset.id));
        const includeGlobal = includeGlobalCb.checked;
        const includePassword = includePwdCb.checked;

        if (selectedIds.size === 0 && !includeGlobal) {
            notify.warning('请至少勾选一个数据库连接或勾选导出全局接口');
            return;
        }

        const exportedConns = connections
            .filter(conn => selectedIds.has(conn.id))
            .map(conn => ({
                id: conn.id,
                name: conn.name || '',
                type: conn.type || 'mysql',
                host: conn.host || '',
                port: conn.port !== undefined && conn.port !== null ? String(conn.port) : '',
                database: conn.database || '',
                schema: conn.type === 'gaussdb' ? ((conn.schema || '').trim() || 'public') : (conn.schema || ''),
                username: conn.username || '',
                password: includePassword ? (conn.password || '') : '',
                enabled: conn.enabled !== false,
                sort: typeof conn.sort === 'number' ? conn.sort : 0
            }));

        const payload = {
            format: DB_EXPORT_FORMAT,
            version: DB_EXPORT_VERSION,
            exportedAt: new Date().toISOString(),
            includesPassword: includePassword,
            includesGlobalUrl: includeGlobal,
            connections: exportedConns
        };

        if (includeGlobal) {
            payload.globalDbTableUrl = currentGlobalUrl;
        }

        downloadJsonFile(payload, `db-connections-${buildExportTimestamp()}.json`);
        notify.success(`已导出 ${exportedConns.length} 个数据库连接${includeGlobal ? '（含全局接口）' : ''}`);
        close();
    });
}

/* -------------------------------------------------------------------------- */
/*                                   导入弹窗                                  */
/* -------------------------------------------------------------------------- */

/**
 * 打开数据库连接导入弹窗
 */
export function openDbImportModal() {
    const { body, footer, close } = createModalShell({
        title: '导入数据库连接配置',
        subtitle: '选择 .json 配置文件后，可逐项勾选连接并自由选择冲突与全局接口处理方式',
        iconSvg: '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="17 8 12 3 7 8"></polyline><line x1="12" y1="3" x2="12" y2="15"></line></svg>'
    });

    // 隐藏的文件输入
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = '.json,application/json';
    fileInput.style.display = 'none';

    const contentWrap = document.createElement('div');
    contentWrap.style.cssText = 'display:flex;flex-direction:column;gap:14px;';
    body.append(fileInput, contentWrap);

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'db-io-btn';
    cancelBtn.textContent = '取消';
    cancelBtn.addEventListener('click', close);

    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'db-io-btn db-io-btn-primary';
    confirmBtn.textContent = '确认导入';
    confirmBtn.disabled = true;

    footer.append(cancelBtn, confirmBtn);

    /** 当前解析出来的导入上下文，点击确认导入时消费 */
    let currentImportExecutor = null;

    /**
     * 渲染初始的文件选择/拖拽界面
     */
    const renderUploadStep = () => {
        contentWrap.innerHTML = '';
        currentImportExecutor = null;
        confirmBtn.disabled = true;

        const dropzone = document.createElement('div');
        dropzone.className = 'db-io-dropzone';
        dropzone.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="12" y1="18" x2="12" y2="12"></line><polyline points="9 15 12 12 15 15"></polyline></svg>';

        const titleEl = document.createElement('div');
        titleEl.className = 'db-io-dropzone-title';
        titleEl.textContent = '点击选择或拖拽 .json 配置文件到此处';

        const descEl = document.createElement('div');
        descEl.className = 'db-io-dropzone-desc';
        descEl.textContent = '支持数据库管理导出的 JSON，也兼容全量备份解压的 dbConnections.json';

        dropzone.append(titleEl, descEl);

        dropzone.addEventListener('click', () => {
            fileInput.value = '';
            fileInput.click();
        });

        dropzone.addEventListener('dragover', (e) => {
            e.preventDefault();
            dropzone.classList.add('is-dragover');
        });
        dropzone.addEventListener('dragleave', () => {
            dropzone.classList.remove('is-dragover');
        });
        dropzone.addEventListener('drop', (e) => {
            e.preventDefault();
            dropzone.classList.remove('is-dragover');
            const file = e.dataTransfer?.files?.[0];
            if (file) handleFileSelected(file);
        });

        contentWrap.appendChild(dropzone);
    };

    /**
     * 读取并解析用户选择的 JSON 文件
     * @param {File} file
     */
    const handleFileSelected = (file) => {
        const reader = new FileReader();
        reader.onload = () => {
            try {
                const parsed = JSON.parse(String(reader.result || ''));
                const result = parseImportedPayload(parsed);
                if (result.connections.length === 0 && !result.hasGlobalUrl) {
                    notify.warning('未在文件中识别到有效的数据库连接或全局接口配置');
                    return;
                }
                if (result.skippedCount > 0) {
                    notify.info(`已自动忽略 ${result.skippedCount} 条格式不完整的记录`);
                }
                renderPreviewStep(file.name, result);
            } catch (err) {
                console.error('解析数据库导入文件失败:', err);
                notify.error('JSON 文件格式错误，请检查文件内容');
            }
        };
        reader.onerror = () => {
            notify.error('读取文件失败，请重试');
        };
        reader.readAsText(file, 'utf-8');
    };

    fileInput.addEventListener('change', () => {
        const file = fileInput.files?.[0];
        if (file) handleFileSelected(file);
    });

    /**
     * 渲染解析后的预览、冲突策略与全局接口选择界面
     * @param {string} fileName
     * @param {{ connections: Array<Object>, hasGlobalUrl: boolean, globalDbTableUrl: string }} data
     */
    const renderPreviewStep = (fileName, data) => {
        contentWrap.innerHTML = '';

        const existingMap = state.dbConnections || {};
        const existingByName = new Map();
        Object.values(existingMap).forEach(conn => {
            if (conn && conn.name) existingByName.set(conn.name, conn);
        });

        // 顶部已选文件条
        const fileBar = document.createElement('div');
        fileBar.className = 'db-io-file-bar';
        const fileNameEl = document.createElement('span');
        fileNameEl.className = 'db-io-file-name';
        fileNameEl.textContent = `已解析文件：${fileName}`;
        const reselectBtn = document.createElement('button');
        reselectBtn.type = 'button';
        reselectBtn.className = 'db-io-btn db-io-btn-sm';
        reselectBtn.textContent = '重新选择';
        reselectBtn.addEventListener('click', () => {
            fileInput.value = '';
            fileInput.click();
        });
        fileBar.append(fileNameEl, reselectBtn);
        contentWrap.appendChild(fileBar);

        // 标记每条记录的冲突状态
        const entries = data.connections.map((conn, index) => {
            const idConflict = Boolean(existingMap[conn.id]);
            const nameConflictConn = existingByName.get(conn.name);
            const nameConflict = Boolean(nameConflictConn && nameConflictConn.id !== conn.id);
            let conflictLabel = '';
            if (idConflict && nameConflict) {
                conflictLabel = 'ID与名称冲突';
            } else if (idConflict) {
                conflictLabel = '同ID冲突';
            } else if (nameConflict) {
                conflictLabel = '同名冲突';
            }
            return {
                index,
                conn,
                idConflict,
                nameConflict,
                conflictLabel,
                hasConflict: idConflict || nameConflict
            };
        });

        const conflictTotal = entries.filter(e => e.hasConflict).length;
        const itemCheckboxes = [];

        // 区块一：待导入连接列表
        if (entries.length > 0) {
            const listSection = document.createElement('div');
            listSection.className = 'db-io-section';

            const listHead = document.createElement('div');
            listHead.className = 'db-io-section-head';

            const selectAllLabel = document.createElement('label');
            selectAllLabel.className = 'db-io-check-label';
            const selectAllCb = document.createElement('input');
            selectAllCb.type = 'checkbox';
            selectAllCb.checked = true;
            const selectAllSpan = document.createElement('span');
            selectAllSpan.className = 'db-io-section-title';
            selectAllSpan.textContent = '选择要导入的数据库连接';
            selectAllLabel.append(selectAllCb, selectAllSpan);

            const countPill = document.createElement('span');
            countPill.className = 'db-io-count-pill';
            listHead.append(selectAllLabel, countPill);
            listSection.appendChild(listHead);

            const listWrap = document.createElement('div');
            listWrap.className = 'db-io-list';

            entries.forEach(entry => {
                const { conn } = entry;
                const label = document.createElement('label');
                label.className = 'db-io-item';

                const cb = document.createElement('input');
                cb.type = 'checkbox';
                cb.checked = true;
                cb.dataset.index = String(entry.index);
                itemCheckboxes.push(cb);

                const info = document.createElement('div');
                info.className = 'db-io-item-info';

                const top = document.createElement('div');
                top.className = 'db-io-item-top';

                const nameEl = document.createElement('span');
                nameEl.className = 'db-io-item-name';
                nameEl.textContent = conn.name;

                const typeBadge = document.createElement('span');
                typeBadge.className = 'db-io-badge db-io-badge-type';
                typeBadge.textContent = getDbTypeName(conn.type);

                top.append(nameEl, typeBadge);

                if (entry.hasConflict) {
                    const warnBadge = document.createElement('span');
                    warnBadge.className = 'db-io-badge db-io-badge-warn';
                    warnBadge.textContent = entry.conflictLabel;
                    top.appendChild(warnBadge);
                }

                const meta = document.createElement('div');
                meta.className = 'db-io-item-meta';
                const hostPort = `${conn.host || ''}${conn.port ? ':' + conn.port : ''}`;
                meta.textContent = [
                    hostPort,
                    conn.database ? `库: ${conn.database}` : '',
                    conn.type === 'gaussdb' ? `Schema: ${(conn.schema || '').trim() || 'public'}` : '',
                    conn.password ? '含密码' : '无密码'
                ].filter(Boolean).join(' · ');

                info.append(top, meta);
                label.append(cb, info);
                listWrap.appendChild(label);
            });

            listSection.appendChild(listWrap);
            contentWrap.appendChild(listSection);

            selectAllCb.addEventListener('change', () => {
                const target = selectAllCb.checked;
                itemCheckboxes.forEach(cb => { cb.checked = target; });
                syncImportState();
            });
            itemCheckboxes.forEach(cb => cb.addEventListener('change', () => syncImportState()));

            // 把计数刷新函数挂到外层便于统一调用
            listSection._updateCount = () => {
                const checkedCount = itemCheckboxes.filter(cb => cb.checked).length;
                countPill.textContent = `已选 ${checkedCount} / ${entries.length}${conflictTotal > 0 ? ` · ${conflictTotal} 项冲突` : ''}`;
                selectAllCb.checked = checkedCount === entries.length;
                selectAllCb.indeterminate = checkedCount > 0 && checkedCount < entries.length;
            };
        }

        // 区块二：连接冲突处理策略（仅当存在冲突时显示，让用户自由选择）
        let conflictStrategyName = 'db-io-conflict-strategy';
        if (conflictTotal > 0) {
            const conflictSection = document.createElement('div');
            conflictSection.className = 'db-io-section';

            const head = document.createElement('div');
            head.className = 'db-io-section-head';
            const titleEl = document.createElement('span');
            titleEl.className = 'db-io-section-title';
            titleEl.textContent = `检测到 ${conflictTotal} 项连接冲突，请选择处理方式`;
            head.appendChild(titleEl);

            const radioGroup = document.createElement('div');
            radioGroup.className = 'db-io-radio-group';

            const strategies = [
                { value: 'rename', title: '重命名追加', desc: '保留本地连接，为导入项生成新 ID 并加后缀', defaultChecked: true },
                { value: 'overwrite', title: '覆盖已有', desc: '用导入配置替换本地同 ID 或同名的连接', defaultChecked: false },
                { value: 'skip', title: '跳过冲突', desc: '保留本地连接，忽略文件中的冲突项', defaultChecked: false }
            ];

            strategies.forEach(st => {
                const opt = document.createElement('label');
                opt.className = 'db-io-radio-option';

                const radio = document.createElement('input');
                radio.type = 'radio';
                radio.name = conflictStrategyName;
                radio.value = st.value;
                radio.checked = st.defaultChecked;

                const textWrap = document.createElement('div');
                textWrap.className = 'db-io-radio-text';
                const t = document.createElement('span');
                t.className = 'db-io-radio-title';
                t.textContent = st.title;
                const d = document.createElement('span');
                d.className = 'db-io-radio-desc';
                d.textContent = st.desc;
                textWrap.append(t, d);

                opt.append(radio, textWrap);
                radioGroup.appendChild(opt);
            });

            conflictSection.append(head, radioGroup);
            contentWrap.appendChild(conflictSection);
        }

        // 区块三：全局接口地址导入选项（当文件包含该字段时显示，冲突由用户自行勾选）
        let importGlobalCb = null;
        if (data.hasGlobalUrl) {
            const currentGlobalUrl = (state.appSettings?.dbTableFetchUrl || '').trim();
            const incomingGlobalUrl = data.globalDbTableUrl;
            const isDifferent = currentGlobalUrl !== incomingGlobalUrl;

            const globalSection = document.createElement('div');
            globalSection.className = 'db-io-section';

            const head = document.createElement('div');
            head.className = 'db-io-section-head';
            const titleEl = document.createElement('span');
            titleEl.className = 'db-io-section-title';
            titleEl.textContent = '全局表接口地址';
            head.appendChild(titleEl);

            if (isDifferent && currentGlobalUrl) {
                const diffBadge = document.createElement('span');
                diffBadge.className = 'db-io-badge db-io-badge-warn';
                diffBadge.textContent = '与本地配置不同';
                head.appendChild(diffBadge);
            }

            const checkLabel = document.createElement('label');
            checkLabel.className = 'db-io-check-label';
            importGlobalCb = document.createElement('input');
            importGlobalCb.type = 'checkbox';
            // 若本地为空则默认勾选；若本地已有不同值，默认不勾选以免误覆盖，交由用户主动勾选
            importGlobalCb.checked = !currentGlobalUrl || !isDifferent;
            const checkText = document.createElement('span');
            checkText.textContent = currentGlobalUrl && isDifferent
                ? '使用导入文件中的地址覆盖本地全局接口'
                : '同时导入全局表接口地址';
            checkLabel.append(importGlobalCb, checkText);

            const compareBox = document.createElement('div');
            compareBox.className = 'db-io-url-compare';

            const makeCompareRow = (labelText, val) => {
                const row = document.createElement('div');
                row.className = 'db-io-url-row';
                const lbl = document.createElement('span');
                lbl.className = 'db-io-url-label';
                lbl.textContent = labelText;
                const valEl = document.createElement('span');
                valEl.className = val ? 'db-io-url-val' : 'db-io-url-val is-empty';
                valEl.textContent = val || '（未配置 / 使用默认）';
                row.append(lbl, valEl);
                return row;
            };

            compareBox.append(
                makeCompareRow('导入文件：', incomingGlobalUrl),
                makeCompareRow('本地当前：', currentGlobalUrl)
            );

            globalSection.append(head, checkLabel, compareBox);
            contentWrap.appendChild(globalSection);

            importGlobalCb.addEventListener('change', () => syncImportState());
        }

        const syncImportState = () => {
            const listSec = contentWrap.querySelector('.db-io-section');
            if (listSec && typeof listSec._updateCount === 'function') {
                listSec._updateCount();
            }
            const checkedConns = itemCheckboxes.filter(cb => cb.checked).length;
            const willImportGlobal = Boolean(importGlobalCb && importGlobalCb.checked);
            confirmBtn.disabled = checkedConns === 0 && !willImportGlobal;
        };

        syncImportState();

        // 注册执行导入逻辑
        currentImportExecutor = async () => {
            const selectedIndices = new Set(
                itemCheckboxes.filter(cb => cb.checked).map(cb => Number(cb.dataset.index))
            );
            const selectedEntries = entries.filter(e => selectedIndices.has(e.index));
            const willImportGlobal = Boolean(importGlobalCb && importGlobalCb.checked);

            if (selectedEntries.length === 0 && !willImportGlobal) {
                notify.warning('请至少选择一项要导入的内容');
                return;
            }

            const strategyRadio = contentWrap.querySelector(`input[name="${conflictStrategyName}"]:checked`);
            const strategy = strategyRadio ? strategyRadio.value : 'rename';

            if (!state.dbConnections) state.dbConnections = {};

            const existingList = Object.values(state.dbConnections);
            let nextSort = existingList.length > 0
                ? Math.max(...existingList.map(c => c.sort || 0)) + 10
                : 10;

            const usedNames = new Set(existingList.map(c => c.name).filter(Boolean));
            let addedCount = 0;
            let overwrittenCount = 0;
            let skippedCount = 0;

            selectedEntries.forEach(({ conn }) => {
                const sameIdTarget = state.dbConnections[conn.id] || null;
                const sameNameTarget = Object.values(state.dbConnections).find(
                    c => c && c.name === conn.name && c.id !== conn.id
                ) || null;
                const hasConflict = Boolean(sameIdTarget || sameNameTarget);

                if (!hasConflict) {
                    const newConn = { ...conn, sort: nextSort };
                    nextSort += 10;
                    state.dbConnections[newConn.id] = newConn;
                    usedNames.add(newConn.name);
                    addedCount += 1;
                    return;
                }

                if (strategy === 'skip') {
                    skippedCount += 1;
                    return;
                }

                if (strategy === 'overwrite') {
                    // 若同时撞了 ID 和另一条记录的名称，优先保留目标主键并移除被覆盖的旧同名项
                    const target = sameIdTarget || sameNameTarget;
                    if (sameIdTarget && sameNameTarget && sameNameTarget.id !== sameIdTarget.id) {
                        delete state.dbConnections[sameNameTarget.id];
                    }
                    const targetId = target.id;
                    const preservedSort = typeof target.sort === 'number' ? target.sort : nextSort;
                    state.dbConnections[targetId] = {
                        ...conn,
                        id: targetId,
                        sort: preservedSort
                    };
                    usedNames.add(conn.name);
                    overwrittenCount += 1;
                    return;
                }

                // strategy === 'rename'
                const newId = sameIdTarget ? buildUniqueId(state.dbConnections) : conn.id;
                const newName = usedNames.has(conn.name) ? buildUniqueName(conn.name, usedNames) : conn.name;
                state.dbConnections[newId] = {
                    ...conn,
                    id: newId,
                    name: newName,
                    sort: nextSort
                };
                nextSort += 10;
                usedNames.add(newName);
                addedCount += 1;
            });

            try {
                if (addedCount > 0 || overwrittenCount > 0) {
                    await saveDatabaseConnections();
                    renderDatabaseConnections();
                }

                if (willImportGlobal) {
                    if (!state.appSettings) state.appSettings = {};
                    state.appSettings.dbTableFetchUrl = data.globalDbTableUrl;
                    saveAppSettings();
                    if (dom.globalDbTableUrlInput) {
                        dom.globalDbTableUrlInput.value = data.globalDbTableUrl;
                    }
                }

                const summaryParts = [];
                if (addedCount > 0) summaryParts.push(`新增 ${addedCount} 条`);
                if (overwrittenCount > 0) summaryParts.push(`覆盖 ${overwrittenCount} 条`);
                if (skippedCount > 0) summaryParts.push(`跳过 ${skippedCount} 条`);
                if (willImportGlobal) summaryParts.push('已更新全局接口');

                notify.success(`导入完成：${summaryParts.join('，') || '无变更'}`);
                close();
            } catch (err) {
                console.error('保存导入的数据库连接失败:', err);
                notify.error('保存导入的数据库连接失败，请重试');
            }
        };
    };

    confirmBtn.addEventListener('click', () => {
        if (typeof currentImportExecutor === 'function') {
            currentImportExecutor();
        }
    });

    renderUploadStep();
}
