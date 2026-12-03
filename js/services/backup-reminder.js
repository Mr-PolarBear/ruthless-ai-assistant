/**
 * @file backup-reminder.js
 * @description 专职负责本地 IndexedDB 数据备份健康度检测与定期提醒服务。
 * 遵循高内聚、低耦合设计，提供分别导出会话/配置、一键全量备份与30天延期提醒。
 */

import { getAllConversationIds } from '../db.js?v=temp';
import { exportConfig } from '../utils.js?v=temp';
import { notify } from '../ui-updater.js?v=temp';
import { BACKUP_TIME_KEYS } from './backup-archive.js?v=temp';
import { openFullBackupModal, pickBackupZipAndRestore } from '../modals/full-backup-modal.js?v=temp';

/** “仅导出会话”入口的预勾选模块：会话 + 记忆总结 + 头像 */
export const CONVERSATION_BACKUP_PRESET = ['conversations', 'hideSummary', 'avatars'];

const STORAGE_KEYS = {
    LAST_BACKUP_TIME: BACKUP_TIME_KEYS.FULL,
    LAST_CONFIG_TIME: BACKUP_TIME_KEYS.CONFIG,
    SNOOZED_UNTIL: 'backup_reminder_snoozed_until'
};

/** 默认未备份预警阈值（14天） */
const DEFAULT_WARNING_DAYS = 14;
/** 最少会话数阈值（少于3条不打扰） */
const MIN_CONV_COUNT = 3;

/**
 * 延期提醒
 * @param {number} days - 延期天数
 */
export function snoozeBackupReminder(days = 7) {
    const snoozeUntil = Date.now() + days * 24 * 60 * 60 * 1000;
    try {
        localStorage.setItem(STORAGE_KEYS.SNOOZED_UNTIL, String(snoozeUntil));
    } catch (e) {
        console.warn('保存延期时间失败:', e);
    }
    hideBackupReminder();
}

/**
 * 隐藏备份提醒横幅
 */
export function hideBackupReminder() {
    const container = document.getElementById('backup-reminder-container');
    if (container) {
        container.style.display = 'none';
        container.innerHTML = '';
    }
}

/**
 * 执行一键备份全部：打开全量 zip 备份弹窗（默认全选所有可导出模块）
 * — 为什么这么写 —
 * 旧版先后下载两个 JSON，漏掉头像/数据库连接/MCP 工具状态等；现统一走单 zip 备份弹窗，
 * 时间戳由弹窗在打包成功后记录，导出成功才隐藏提醒横幅，杜绝失败也提示“已备份”。
 */
export function executeBackupAll() {
    openFullBackupModal({ onExported: () => hideBackupReminder() });
}

/**
 * 打开“会话 + 头像”预勾选的备份弹窗（设置-会话管理“全部导出”与提醒横幅“导出会话”共用）
 */
export function executeConversationBackup() {
    openFullBackupModal({ preset: CONVERSATION_BACKUP_PRESET, onExported: () => hideBackupReminder() });
}

/**
 * 渲染备份提醒横幅
 * @param {number} daysUnbacked - 未备份天数
 */
function renderReminderBanner(daysUnbacked) {
    const container = document.getElementById('backup-reminder-container');
    if (!container) return;

    const daysText = daysUnbacked > 99 ? '99+' : String(daysUnbacked);

    container.innerHTML = `
        <div class="backup-reminder-card">
            <div class="backup-reminder-header">
                <div class="backup-reminder-title-wrap">
                    <span class="backup-reminder-icon"><svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;color:#e6a23c;"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path></svg></span>
                    <span class="backup-reminder-title">数据备份健康度提醒</span>
                </div>
                <button class="backup-reminder-close-btn" title="7天后再提醒">&times;</button>
            </div>
            <div class="backup-reminder-body">
                <div class="backup-reminder-msg">
                    已有 <strong class="backup-days-highlight">${daysText}</strong> 天未全量备份，为防止浏览器缓存意外清理，建议备份：
                </div>
                <div class="backup-reminder-actions-row">
                    <button id="backup-btn-all" class="backup-action-btn primary" title="打开备份弹窗，导出单个 zip 全量备份包"><svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:4px;"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>一键备份全部</button>
                    <button id="backup-btn-conv" class="backup-action-btn secondary" title="导出会话 + 记忆总结 + 头像 zip"><svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:4px;"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"></path><path d="m3.3 7 8.7 5 8.7-5"></path><path d="M12 22V12"></path></svg>导出会话</button>
                    <button id="backup-btn-config" class="backup-action-btn secondary" title="仅导出全局配置 JSON"><svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:4px;"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>导出配置</button>
                    <button id="backup-btn-snooze30" class="backup-action-btn text-btn" title="30天内不再显示此提醒"><svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-1px;margin-right:3px;"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>延期30天提醒</button>
                </div>
            </div>
        </div>
    `;

    container.style.display = 'block';

    // 绑定事件
    const btnAll = container.querySelector('#backup-btn-all');
    const btnConv = container.querySelector('#backup-btn-conv');
    const btnConfig = container.querySelector('#backup-btn-config');
    const btnSnooze30 = container.querySelector('#backup-btn-snooze30');
    const btnClose = container.querySelector('.backup-reminder-close-btn');

    if (btnAll) {
        btnAll.addEventListener('click', executeBackupAll);
    }
    if (btnConv) {
        btnConv.addEventListener('click', executeConversationBackup);
    }
    if (btnConfig) {
        btnConfig.addEventListener('click', () => {
            exportConfig();
            try {
                localStorage.setItem(STORAGE_KEYS.LAST_CONFIG_TIME, String(Date.now()));
            } catch (_) {}
            notify.success('已完成全局配置导出！');
        });
    }
    if (btnSnooze30) {
        btnSnooze30.addEventListener('click', () => {
            snoozeBackupReminder(30);
            notify.info('已设置 30 天后再次提醒备份');
        });
    }
    if (btnClose) {
        btnClose.addEventListener('click', () => {
            snoozeBackupReminder(7);
            notify.info('已设置 7 天后再次提醒备份');
        });
    }
}

/**
 * 检测本地数据健康度并决定是否展现提醒
 */
export async function checkBackupHealth() {
    try {
        // 1. 检查是否在用户延期提醒期内
        const snoozedUntil = localStorage.getItem(STORAGE_KEYS.SNOOZED_UNTIL);
        if (snoozedUntil && Date.now() < Number(snoozedUntil)) {
            return;
        }

        // 2. 统计当前实际会话数量
        const convIds = await getAllConversationIds();
        if (!Array.isArray(convIds) || convIds.length < MIN_CONV_COUNT) {
            return; // 会话较少时不打扰
        }

        // 3. 计算距离上次全量备份的天数
        const lastBackupStr = localStorage.getItem(STORAGE_KEYS.LAST_BACKUP_TIME);
        let daysUnbacked = DEFAULT_WARNING_DAYS;

        if (lastBackupStr && !isNaN(Number(lastBackupStr))) {
            const lastTime = Number(lastBackupStr);
            daysUnbacked = Math.floor((Date.now() - lastTime) / (24 * 60 * 60 * 1000));
        } else {
            // 从未备份过：设置默认未备份天数为 15 天
            daysUnbacked = 15;
        }

        // 4. 超过阈值则展示提醒横幅
        if (daysUnbacked >= DEFAULT_WARNING_DAYS) {
            renderReminderBanner(daysUnbacked);
        }
    } catch (err) {
        console.warn('备份健康度检测失败:', err);
    }
}

/**
 * 初始化备份提醒服务
 */
export function initBackupReminder() {
    // 延迟 1.2 秒检测，避免阻塞页面首屏渲染
    setTimeout(() => {
        checkBackupHealth();

        // 绑定设置弹窗中“一键全量备份全部数据”按钮
        const modalBackupBtn = document.getElementById('backup-all-data-modal-btn');
        if (modalBackupBtn && !modalBackupBtn.dataset.bound) {
            modalBackupBtn.dataset.bound = 'true';
            modalBackupBtn.addEventListener('click', executeBackupAll);
        }

        // 绑定设置弹窗中“从备份包恢复”按钮
        const restoreBtn = document.getElementById('restore-backup-zip-btn');
        if (restoreBtn && !restoreBtn.dataset.bound) {
            restoreBtn.dataset.bound = 'true';
            restoreBtn.addEventListener('click', pickBackupZipAndRestore);
        }
    }, 1200);
}
