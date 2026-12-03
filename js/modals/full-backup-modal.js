/**
 * @file full-backup-modal.js
 * @description 全量 zip 备份导出弹窗 + zip 备份包恢复弹窗（纯交互层，数据读写全部委托 backup-archive.js）。
 *
 * — 为什么这么写 —
 * 1. 弹窗 DOM 动态创建为单例，不往已经很臃肿的 modals.html 里堆模板；
 * 2. 模块列表完全由 BACKUP_MODULES 驱动，新增备份模块无需改动本文件；
 * 3. 恢复完成后整页刷新，让所有业务模块从持久化存储重新加载，杜绝旧内存态回写覆盖恢复结果。
 */

import { escapeHtml } from '../utils.js?v=temp';
import { notify } from '../ui-updater.js?v=temp';
import { showConfirm } from '../modals/app-dialog.js?v=temp';
import {
    BACKUP_MODULES,
    BACKUP_TYPE,
    RESTORE_STRATEGY,
    collectBackupSummary,
    buildFullBackupZip,
    parseBackupZip,
    restoreFullBackup,
    recordBackupTimestamps,
    downloadBlobFile,
    formatBytes,
    LARGE_BACKUP_WARN_SIZE
} from '../services/backup-archive.js?v=temp';

/** 弹窗单例节点 */
let exportOverlay = null;
let restoreOverlay = null;
/** 导出成功回调（由调用方传入，如隐藏备份提醒横幅） */
let exportedCallback = null;
/** 当前待恢复的已解析备份包 */
let pendingRestore = null;
/** 最近一次统计结果（refreshExportSelectionState 需要读取缺失头像/会话体积来决定警告显隐） */
let exportSummary = null;

/** 统一图标（Lucide 风格） */
const ICONS = {
    archive: '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8v13H3V8"></path><path d="M1 3h22v5H1z"></path><path d="M10 12h4"></path></svg>',
    restore: '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"></path><path d="M3 3v5h5"></path></svg>',
    alert: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>'
};

/**
 * 创建通用弹窗骨架（复用项目 .modal-overlay / .modal-content 主题样式）
 * @param {string} id - 遮罩ID
 * @param {string} title - 标题
 * @param {string} icon - 标题图标 SVG
 * @param {Function} onClose - 关闭回调
 * @returns {HTMLElement}
 */
function createShell(id, title, icon, onClose) {
    const overlay = document.createElement('div');
    overlay.id = id;
    overlay.className = 'modal-overlay full-backup-overlay';
    overlay.innerHTML = `
        <div class="modal-content full-backup-dialog">
            <div class="modal-header">
                <h3 class="full-backup-title">${icon}<span>${escapeHtml(title)}</span></h3>
                <button type="button" class="modal-close-btn full-backup-close" title="关闭">&times;</button>
            </div>
            <div class="modal-body full-backup-body"></div>
            <div class="full-backup-progress"><div class="full-backup-progress-track"><div class="full-backup-progress-fill"></div></div><div class="full-backup-progress-text"></div></div>
            <div class="modal-actions full-backup-actions"></div>
        </div>`;
    overlay.addEventListener('click', (e) => {
        // 打包/恢复进行中禁止关闭：中途关闭会让用户误以为操作已取消，实际后台仍在写入
        if (overlay.dataset.busy === '1') return;
        if (e.target === overlay || e.target.closest('.full-backup-close')) onClose();
    });
    document.body.appendChild(overlay);
    return overlay;
}

/**
 * 切换弹窗忙碌状态：禁用一切可操作控件并显示进度条
 * — 为什么这么写 —
 * 打包/恢复期间用户若修改勾选或重复点击，会产生并发写入或状态错乱；
 * 统一在这里禁用 confirm/cancel/close/列表控件/全选按钮，恢复时逆操作。
 * @param {HTMLElement} overlay - 弹窗遮罩
 * @param {boolean} busy - 是否忙碌
 */
function setOverlayBusy(overlay, busy) {
    if (!overlay) return;
    overlay.dataset.busy = busy ? '1' : '0';
    const progress = overlay.querySelector('.full-backup-progress');
    if (progress) progress.style.display = busy ? 'block' : 'none';
    if (busy) updateOverlayProgress(overlay, { percent: 0, text: '' });
    overlay.querySelectorAll('.full-backup-confirm, .full-backup-cancel, .full-backup-close').forEach(el => { el.disabled = busy; });
    overlay.querySelectorAll('.full-backup-module-list input, .full-backup-module-list select, .full-backup-mini-btn').forEach(el => { el.disabled = busy; });
}

/**
 * 更新弹窗进度条
 * @param {HTMLElement} overlay - 弹窗遮罩
 * @param {{ percent: number, text: string }} progress - 进度
 */
function updateOverlayProgress(overlay, { percent, text }) {
    if (!overlay) return;
    const fill = overlay.querySelector('.full-backup-progress-fill');
    const label = overlay.querySelector('.full-backup-progress-text');
    if (fill) fill.style.width = `${Math.min(100, Math.max(0, percent))}%`;
    // textContent 而非 innerHTML：进度文案含动态内容，杜绝注入风险
    if (label) label.textContent = `${text}（${Math.floor(percent)}%）`;
}

/**
 * 显示 / 隐藏弹窗
 * @param {HTMLElement} overlay - 遮罩
 * @param {boolean} visible - 是否显示
 */
function toggleOverlay(overlay, visible) {
    if (!overlay) return;
    overlay.classList.toggle('visible', visible);
    overlay.style.display = visible ? 'flex' : 'none';
}

/**
 * 生成模块敏感标签 HTML
 * @param {Object} mod - 模块定义
 * @returns {string}
 */
function sensitiveTag(mod) {
    return mod.sensitive ? `<span class="full-backup-tag danger">${escapeHtml(mod.sensitiveHint || '含敏感信息')}</span>` : '';
}

/* -------------------------------------------------------------------------- */
/*                                  导出弹窗                                    */
/* -------------------------------------------------------------------------- */

/**
 * 关闭导出弹窗
 */
export function closeFullBackupModal() {
    toggleOverlay(exportOverlay, false);
}

/**
 * 刷新导出弹窗已选数量与敏感警告显示
 */
function refreshExportSelectionState() {
    if (!exportOverlay) return;
    const boxes = Array.from(exportOverlay.querySelectorAll('.full-backup-module-check'));
    const checked = boxes.filter(b => b.checked);
    exportOverlay.querySelector('.full-backup-selected-count').textContent = `已选 ${checked.length} / ${boxes.length}`;
    const hasSensitive = checked.some(b => b.dataset.sensitive === '1');
    exportOverlay.querySelector('.full-backup-sensitive-warning').style.display = hasSensitive ? 'flex' : 'none';

    // — 警告为什么放顶部统一显隐 —
    // 头像缺失/体积过大与"是否勾选该模块"强相关，放在行内会被滚动裁剪看不见，
    // 顶部警告区始终可见；勾选状态变化时统一在这里刷新，避免多处维护显隐逻辑。
    const statMap = Object.fromEntries((exportSummary || []).map(s => [s.id, s]));
    const isChecked = (id) => checked.some(b => b.dataset.id === id);

    const missingWarn = exportOverlay.querySelector('.full-backup-avatar-missing-warning');
    const missingIds = (statMap.avatars && statMap.avatars.missingIds) || [];
    const showMissing = isChecked('avatars') && missingIds.length > 0;
    missingWarn.style.display = showMissing ? 'flex' : 'none';
    if (showMissing) {
        missingWarn.querySelector('span').textContent = `有 ${missingIds.length} 个头像引用缺失图片文件（源数据已缺失），备份时将跳过。`;
        // title 列出具体 ID 便于排查（直接赋值 DOM 属性，浏览器不会当 HTML 解析，无需转义）
        missingWarn.title = missingIds.join('\n');
    }

    const largeWarn = exportOverlay.querySelector('.full-backup-large-warning');
    const convSize = (statMap.conversations && Number(statMap.conversations.size)) || 0;
    const showLarge = isChecked('conversations') && convSize > LARGE_BACKUP_WARN_SIZE;
    largeWarn.style.display = showLarge ? 'flex' : 'none';
    if (showLarge) {
        largeWarn.querySelector('span').textContent = `会话数据约 ${formatBytes(convSize)}，体积较大：手机端或低内存设备可能因内存不足导致备份失败，建议在电脑端操作。`;
    }

    exportOverlay.querySelector('.full-backup-confirm').disabled = checked.length === 0;
}

/**
 * 渲染导出模块列表
 * @param {Array<Object>} summary - collectBackupSummary 结果
 * @param {Array<string>|null} preset - 预勾选模块（null 表示全选）
 */
function renderExportList(summary, preset) {
    // 存一份供 refreshExportSelectionState 读取（勾选变化时不再重新统计）
    exportSummary = summary;
    const statMap = Object.fromEntries(summary.map(s => [s.id, s]));
    const list = exportOverlay.querySelector('.full-backup-module-list');
    list.innerHTML = BACKUP_MODULES.map(mod => {
        const stat = statMap[mod.id] || { count: 0 };
        const checked = !preset || preset.includes(mod.id);
        // 头像体积按大爷要求红字醒目展示，方便判断是否值得导出
        let sizeHtml;
        if (mod.kind === 'avatars') {
            sizeHtml = `<span class="full-backup-size-danger">${stat.count} 张 · ${formatBytes(stat.size || 0)}</span>`;
        } else if (mod.kind === 'conversations' && Number.isFinite(Number(stat.size))) {
            // 会话附带体积：体积是用户判断"该不该在手机上备份"的关键信息
            sizeHtml = `<span class="full-backup-count">${stat.count} 项 · 约 ${formatBytes(stat.size)}</span>`;
        } else {
            sizeHtml = `<span class="full-backup-count">${stat.count} 项</span>`;
        }
        return `
            <label class="full-backup-module-row">
                <input type="checkbox" class="full-backup-module-check" data-id="${mod.id}" data-sensitive="${mod.sensitive ? '1' : '0'}" ${checked ? 'checked' : ''}>
                <div class="full-backup-module-main">
                    <div class="full-backup-module-name">${escapeHtml(mod.label)}${sensitiveTag(mod)}</div>
                    <div class="full-backup-module-desc">${escapeHtml(mod.desc)}</div>
                </div>
                ${sizeHtml}
            </label>`;
    }).join('');
    // 单例弹窗复用同一列表节点，重新打开时回到顶部
    list.scrollTop = 0;
    refreshExportSelectionState();
}

/**
 * 创建导出弹窗单例
 * @returns {HTMLElement}
 */
function getExportOverlay() {
    if (exportOverlay) return exportOverlay;
    exportOverlay = createShell('full-backup-export-overlay', '一键备份全部数据', ICONS.archive, closeFullBackupModal);
    exportOverlay.querySelector('.full-backup-body').innerHTML = `
        <div class="full-backup-alert danger full-backup-sensitive-warning">
            ${ICONS.alert}
            <span>备份包为<strong>明文 zip</strong>，将包含 API Key、数据库账号密码、绘图 API Key 等敏感信息，请妥善保管，切勿发送给他人或上传到公共网盘。</span>
        </div>
        <div class="full-backup-alert warn full-backup-avatar-missing-warning">
            ${ICONS.alert}
            <span></span>
        </div>
        <div class="full-backup-alert warn full-backup-large-warning">
            ${ICONS.alert}
            <span></span>
        </div>
        <div class="full-backup-toolbar">
            <span class="full-backup-selected-count"></span>
            <div class="full-backup-toolbar-btns">
                <button type="button" class="full-backup-mini-btn" data-act="all">全选</button>
                <button type="button" class="full-backup-mini-btn" data-act="none">全不选</button>
            </div>
        </div>
        <div class="full-backup-module-list"><div class="full-backup-loading">正在统计本地数据...</div></div>
        <p class="settings-hint full-backup-footnote">不包含：回收站会话、未发送草稿、云同步令牌 / 加密密钥 / 设备身份。</p>`;
    exportOverlay.querySelector('.full-backup-actions').innerHTML = `
        <button type="button" class="cancel-button full-backup-cancel">取消</button>
        <button type="button" class="full-backup-confirm">导出 zip 备份</button>`;

    exportOverlay.querySelector('.full-backup-cancel').addEventListener('click', closeFullBackupModal);
    exportOverlay.querySelector('.full-backup-module-list').addEventListener('change', refreshExportSelectionState);
    exportOverlay.querySelector('.full-backup-toolbar-btns').addEventListener('click', (e) => {
        const act = e.target.closest('[data-act]')?.dataset.act;
        if (!act) return;
        exportOverlay.querySelectorAll('.full-backup-module-check').forEach(b => { b.checked = act === 'all'; });
        refreshExportSelectionState();
    });
    exportOverlay.querySelector('.full-backup-confirm').addEventListener('click', executeFullBackupExport);
    return exportOverlay;
}

/**
 * 打开全量备份导出弹窗
 * @param {{ preset?: Array<string>, onExported?: Function }} [options] - preset 预勾选模块；onExported 导出成功回调
 */
export async function openFullBackupModal(options = {}) {
    const overlay = getExportOverlay();
    exportedCallback = typeof options.onExported === 'function' ? options.onExported : null;
    overlay.querySelector('.full-backup-module-list').innerHTML = '<div class="full-backup-loading">正在统计本地数据...</div>';
    overlay.querySelector('.full-backup-confirm').disabled = true;
    toggleOverlay(overlay, true);
    try {
        const summary = await collectBackupSummary();
        renderExportList(summary, Array.isArray(options.preset) ? options.preset : null);
    } catch (e) {
        console.error('[full-backup-modal] 统计备份数据失败:', e);
        overlay.querySelector('.full-backup-module-list').innerHTML = `<div class="full-backup-loading danger">统计失败：${escapeHtml(e.message || String(e))}</div>`;
    }
}

/**
 * 执行 zip 导出
 */
async function executeFullBackupExport() {
    const btn = exportOverlay.querySelector('.full-backup-confirm');
    const selectedIds = Array.from(exportOverlay.querySelectorAll('.full-backup-module-check:checked')).map(b => b.dataset.id);
    if (selectedIds.length === 0) return;
    setOverlayBusy(exportOverlay, true);
    btn.textContent = '正在打包...';
    try {
        const { blob, fileName } = await buildFullBackupZip(selectedIds, {
            onProgress: (p) => updateOverlayProgress(exportOverlay, p)
        });
        downloadBlobFile(blob, fileName);
        // 只有打包与下载触发都成功后才记录时间戳，杜绝“失败也提示已备份”
        recordBackupTimestamps(selectedIds);
        notify.success(`备份完成：${fileName}（${formatBytes(blob.size)}）`);
        if (exportedCallback) exportedCallback(selectedIds);
        closeFullBackupModal();
    } catch (e) {
        console.error('[full-backup-modal] 导出备份失败:', e);
        notify.error(`备份失败：${e.message || e}`);
    } finally {
        setOverlayBusy(exportOverlay, false);
        btn.disabled = false;
        btn.textContent = '导出 zip 备份';
    }
}

/* -------------------------------------------------------------------------- */
/*                                  恢复弹窗                                    */
/* -------------------------------------------------------------------------- */

/**
 * 关闭恢复弹窗并释放已解析的备份包
 */
export function closeRestoreBackupModal() {
    toggleOverlay(restoreOverlay, false);
    pendingRestore = null;
}

/**
 * 刷新恢复弹窗覆盖警告与按钮状态
 */
function refreshRestoreState() {
    if (!restoreOverlay) return;
    const rows = Array.from(restoreOverlay.querySelectorAll('.full-backup-module-row'));
    let checkedCount = 0;
    let hasOverwrite = false;
    rows.forEach(row => {
        const box = row.querySelector('.full-backup-module-check');
        const select = row.querySelector('.full-backup-strategy');
        if (select) select.disabled = !box.checked;
        if (!box.checked) return;
        checkedCount++;
        if (select && select.value === RESTORE_STRATEGY.OVERWRITE) hasOverwrite = true;
        row.classList.toggle('overwrite', !!select && select.value === RESTORE_STRATEGY.OVERWRITE);
    });
    rows.forEach(row => { if (!row.querySelector('.full-backup-module-check').checked) row.classList.remove('overwrite'); });
    restoreOverlay.querySelector('.full-backup-overwrite-warning').style.display = hasOverwrite ? 'flex' : 'none';

    // 会话体积超过阈值时提示：恢复同样需要把数据读进内存，手机端大压缩包容易失败
    const largeWarn = restoreOverlay.querySelector('.full-backup-large-warning');
    const convInfo = pendingRestore && pendingRestore.manifest.modules && pendingRestore.manifest.modules.conversations;
    const convSize = convInfo && Number.isFinite(Number(convInfo.size)) ? Number(convInfo.size) : 0;
    const convChecked = rows.some(row => {
        const box = row.querySelector('.full-backup-module-check');
        return box.checked && box.dataset.id === 'conversations';
    });
    const showLarge = convChecked && convSize > LARGE_BACKUP_WARN_SIZE;
    largeWarn.style.display = showLarge ? 'flex' : 'none';
    if (showLarge) {
        largeWarn.querySelector('span').textContent = `会话数据约 ${formatBytes(convSize)}，体积较大：手机端或低内存设备可能因内存不足导致恢复失败，建议在电脑端操作。`;
    }

    restoreOverlay.querySelector('.full-backup-confirm').disabled = checkedCount === 0;
}

/**
 * 创建恢复弹窗单例
 * @returns {HTMLElement}
 */
function getRestoreOverlay() {
    if (restoreOverlay) return restoreOverlay;
    restoreOverlay = createShell('full-backup-restore-overlay', '从备份包恢复', ICONS.restore, closeRestoreBackupModal);
    restoreOverlay.querySelector('.full-backup-body').innerHTML = `
        <div class="full-backup-meta"></div>
        <div class="full-backup-alert info">
            ${ICONS.alert}
            <span>合并：写入备份数据并覆盖同 ID 项，保留本地额外数据。覆盖：以备份为准，删除本地多出的数据。恢复完成后页面将自动刷新，请先关闭本应用的其他标签页。</span>
        </div>
        <div class="full-backup-alert danger full-backup-overwrite-warning">
            ${ICONS.alert}
            <span>已选择<strong>覆盖恢复</strong>的模块会删除备份之后新增的本地数据，且不可撤销！建议先导出一份当前数据备份。</span>
        </div>
        <div class="full-backup-alert warn full-backup-large-warning">
            ${ICONS.alert}
            <span></span>
        </div>
        <div class="full-backup-module-list"></div>`;
    restoreOverlay.querySelector('.full-backup-actions').innerHTML = `
        <button type="button" class="cancel-button full-backup-cancel">取消</button>
        <button type="button" class="full-backup-confirm">开始恢复</button>`;
    restoreOverlay.querySelector('.full-backup-cancel').addEventListener('click', closeRestoreBackupModal);
    restoreOverlay.querySelector('.full-backup-module-list').addEventListener('change', refreshRestoreState);
    restoreOverlay.querySelector('.full-backup-confirm').addEventListener('click', executeRestore);
    return restoreOverlay;
}

/**
 * 渲染恢复模块列表（仅展示备份包中实际存在的模块）
 * @param {Object} manifest - 备份清单
 */
function renderRestoreList(manifest) {
    const created = manifest.createdAt ? new Date(manifest.createdAt).toLocaleString() : '未知时间';
    restoreOverlay.querySelector('.full-backup-meta').textContent = `备份时间：${created}`;
    const modules = BACKUP_MODULES.filter(m => manifest.modules && manifest.modules[m.id]);
    restoreOverlay.querySelector('.full-backup-module-list').innerHTML = modules.map(mod => {
        const info = manifest.modules[mod.id];
        // 头像按“张”计（与导出弹窗口径统一）；会话附带体积便于判断设备能否吃得消
        let countText;
        if (mod.kind === 'avatars') {
            countText = `<span class="full-backup-size-danger">${Number(info.count) || 0} 张 · ${formatBytes(info.size || 0)}</span>`;
        } else if (mod.kind === 'conversations' && Number.isFinite(Number(info.size))) {
            countText = `<span class="full-backup-count">${Number(info.count) || 0} 项 · 约 ${formatBytes(info.size)}</span>`;
        } else {
            countText = `<span class="full-backup-count">${Number(info.count) || 0} 项</span>`;
        }
        const strategyHtml = mod.lockedStrategy
            ? `<span class="full-backup-locked">${escapeHtml(mod.lockedHint || '仅支持合并')}</span>`
            : `<select class="full-backup-strategy" data-id="${mod.id}">
                    <option value="${RESTORE_STRATEGY.MERGE}" selected>合并</option>
                    <option value="${RESTORE_STRATEGY.OVERWRITE}">覆盖</option>
               </select>`;
        return `
            <div class="full-backup-module-row">
                <label class="full-backup-module-label">
                    <input type="checkbox" class="full-backup-module-check" data-id="${mod.id}" checked>
                    <div class="full-backup-module-main">
                        <div class="full-backup-module-name">${escapeHtml(mod.label)}${sensitiveTag(mod)}</div>
                        <div class="full-backup-module-desc">${countText}</div>
                    </div>
                </label>
                ${strategyHtml}
            </div>`;
    }).join('') || '<div class="full-backup-loading">备份包中没有可恢复的模块</div>';
    restoreOverlay.querySelector('.full-backup-module-list').scrollTop = 0;
    refreshRestoreState();
}

/**
 * 解析 zip 并打开恢复弹窗
 * @param {{ zip: Object, manifest: Object }} parsed - parseBackupZip 结果
 */
export function openRestoreBackupModal(parsed) {
    if (!parsed || parsed.manifest.type !== BACKUP_TYPE.FULL) {
        notify.error('该压缩包不是全量备份包');
        return;
    }
    pendingRestore = parsed;
    const overlay = getRestoreOverlay();
    renderRestoreList(parsed.manifest);
    toggleOverlay(overlay, true);
}

/**
 * 弹出文件选择框，选择 zip 备份包后进入恢复流程
 */
export function pickBackupZipAndRestore() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.zip,application/zip';
    input.addEventListener('change', async () => {
        const file = input.files && input.files[0];
        if (!file) return;
        try {
            openRestoreBackupModal(await parseBackupZip(file));
        } catch (e) {
            console.error('[full-backup-modal] 解析备份包失败:', e);
            notify.error(`解析备份包失败：${e.message || e}`);
        }
    });
    input.click();
}

/**
 * 执行恢复
 */
async function executeRestore() {
    if (!pendingRestore) return;
    const plan = {};
    restoreOverlay.querySelectorAll('.full-backup-module-row').forEach(row => {
        const box = row.querySelector('.full-backup-module-check');
        if (!box.checked) return;
        const select = row.querySelector('.full-backup-strategy');
        plan[box.dataset.id] = select ? select.value : RESTORE_STRATEGY.MERGE;
    });
    const overwriteLabels = BACKUP_MODULES.filter(m => plan[m.id] === RESTORE_STRATEGY.OVERWRITE).map(m => m.label);
    const confirmText = overwriteLabels.length > 0
        ? `以下模块将以备份【覆盖】本地数据，本地多出的数据会被删除且不可撤销：\n\n${overwriteLabels.join('、')}\n\n确定继续恢复吗？`
        : '确定从备份包恢复所选模块吗？恢复完成后页面将自动刷新。';
    if (!await showConfirm({ title: '确认恢复', message: confirmText, confirmText: '开始恢复', danger: overwriteLabels.length > 0 })) return;

    const btn = restoreOverlay.querySelector('.full-backup-confirm');
    setOverlayBusy(restoreOverlay, true);
    btn.textContent = '正在恢复...';
    try {
        const { results, errors } = await restoreFullBackup(pendingRestore, plan, {
            onProgress: (p) => updateOverlayProgress(restoreOverlay, p)
        });
        if (errors.length > 0) {
            // 部分失败：先恢复控件并关闭弹窗，保证 notify.alert 的错误明细能被看见
            setOverlayBusy(restoreOverlay, false);
            notify.alert(`以下模块恢复失败，其余模块已恢复：\n${errors.map(e => `${e.label}：${e.message}`).join('\n')}\n\n页面将在 4 秒后自动刷新。`, '部分恢复失败');
            closeRestoreBackupModal();
        } else {
            // 全部成功：停留在 100% 进度直到页面刷新，不关闭弹窗、保持 busy，
            // 让用户明确感知"已恢复完成、即将刷新"，避免在间隙期误操作
            updateOverlayProgress(restoreOverlay, { percent: 100, text: '恢复完成，即将刷新页面...' });
            notify.success(`恢复完成（${results.length} 个模块），即将刷新页面...`);
        }
        // 留出提示阅读时间后整页刷新，让各模块从持久化存储重新加载
        setTimeout(() => window.location.reload(), errors.length > 0 ? 4000 : 1200);
    } catch (e) {
        console.error('[full-backup-modal] 恢复失败:', e);
        notify.error(`恢复失败：${e.message || e}`);
        setOverlayBusy(restoreOverlay, false);
        btn.disabled = false;
        btn.textContent = '开始恢复';
        // setOverlayBusy 会把所有策略下拉框一并启用，这里按勾选状态重新同步（未勾选模块的下拉框应保持禁用）
        refreshRestoreState();
    }
}
