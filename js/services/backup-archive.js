/**
 * @file backup-archive.js
 * @description 全量 zip 备份与恢复核心服务（纯数据层，不涉及任何弹窗 DOM）。
 *
 * — 为什么这么写 —
 * 1. 旧版“一键备份全部”只是先后下载 配置 JSON + 会话 JSON，头像 Blob、数据库连接、MCP 工具状态、
 *    默认正则启停、绘图工作台、外观偏好等全部遗漏；本模块统一打成单个 zip，并附带 manifest 自描述清单。
 * 2. 采用“持久化存储原始快照”而非内存 state：备份的就是刷新后浏览器真正会读到的数据，
 *    恢复时直接写回 LocalStorage / IndexedDB 再整页刷新，避免与各业务模块的内存态、冲突映射逻辑耦合。
 * 3. 恢复时只写入模块定义白名单内的 key / store，绝不信任 zip 内任意 key，防止恶意备份包污染本地存储。
 * 4. 新增可备份的数据时，只需在 BACKUP_MODULES 中追加一项定义，导出/统计/恢复/弹窗全部自动生效。
 */

import {
    openDB,
    AVATARS_STORE,
    CONVERSATIONS_STORE,
    DB_CONNECTIONS_STORE,
    WORLDBOOK_STORE
} from '../db.js?v=temp';

/** 备份包格式标识（用于导入时识别是否为本应用备份包） */
export const BACKUP_FORMAT = 'ruthless-ai-backup';
/** 备份包结构版本（结构不兼容升级时递增） */
export const BACKUP_SCHEMA_VERSION = 1;
/** 备份包类型：全量备份 / 单会话导出 */
export const BACKUP_TYPE = { FULL: 'full', SINGLE_CONVERSATION: 'single-conversation' };
/** 恢复策略：合并（保留本地额外数据）/ 覆盖（以备份为准） */
export const RESTORE_STRATEGY = { MERGE: 'merge', OVERWRITE: 'overwrite' };

/** 备份提醒服务使用的时间戳 key（backup-reminder.js 共用，避免两处字符串漂移） */
export const BACKUP_TIME_KEYS = { FULL: 'last_full_backup_time', CONFIG: 'last_config_backup_time' };

/** 全量备份包中会话单文件目录（每个会话一个独立 JSON，避免拼接超大字符串） */
const CONVERSATIONS_DIR = 'data/conversations/';
/** 会话恢复时每批写入的条数（分批事务，降低内存峰值） */
const CONVERSATION_RESTORE_BATCH = 10;
/** 会话数据体积超过该值时弹窗提示建议在电脑端操作（手机/低内存设备容易 OOM） */
export const LARGE_BACKUP_WARN_SIZE = 300 * 1024 * 1024;

/** 云同步设置中允许备份的“连接偏好”字段（deviceId / userId 属于本机身份，token / encKey 在独立库中，均不备份） */
const SYNC_PREF_FIELDS = ['serverUrl', 'username', 'deviceName', 'enableAiRelay'];
const SYNC_SETTINGS_KEY = 'ai-chat-sync-settings-v1';
/** 备忘录在 LocalStorage 中的镜像 key（IndexedDB 为空时启动会从这里迁移，因此恢复时必须同步写入） */
const WORLDBOOK_MIRROR_KEY = 'ai-chat-worldbook-v1';
const APP_SETTINGS_KEY = 'ai-chat-appsettings-v2';
/** 数据库连接在 db_connections_store 中的固定存储 key */
const DB_CONNECTIONS_KEY = 'all_connections';

/**
 * 备份模块定义表
 * kind:
 *  - local：LocalStorage 原始字符串快照，keys 为白名单
 *  - conversations / avatars / worldBook / dbConnections / syncPrefs：需要特殊读写的模块
 * sensitive：包含明文密钥/密码，弹窗中红色警示
 * lockedStrategy：只允许单一恢复策略（避免覆盖导致误删关联数据）
 */
export const BACKUP_MODULES = [
    { id: 'conversations', label: '会话记录', desc: '全部分支、消息、实时模式等（不含回收站）', kind: 'conversations' },
    { id: 'hideSummary', label: '记忆总结与隐藏配置', desc: '各会话的长期记忆、总结快照与隐藏楼层', kind: 'local', keys: ['ai-chat-hide-summary-v1'] },
    { id: 'avatars', label: '头像图片', desc: '用户头像与会话头像（原图 + 缩略图）', kind: 'avatars', lockedStrategy: RESTORE_STRATEGY.MERGE, lockedHint: '按头像ID写入，不删除本地头像' },
    { id: 'worldBook', label: '世界书 / 备忘录', desc: '全部备忘录条目与会话绑定关系', kind: 'worldBook' },
    { id: 'personas', label: '角色预设', desc: '全部角色 Prompt 配置', kind: 'local', keys: ['ai-chat-personas-v1'] },
    { id: 'regexRules', label: '正则规则', desc: '自定义全局/会话正则 + 系统默认规则启停状态', kind: 'local', keys: ['ai-chat-regex-rules-v1'] },
    { id: 'apiEndpoints', label: 'API 端点', desc: '接口地址、模型与参数配置', kind: 'local', keys: ['ai-chat-api-endpoints-v1'], sensitive: true, sensitiveHint: '含 API Key' },
    { id: 'appSettings', label: '应用设置', desc: '渲染、发送、字体、模型参数等全局设置', kind: 'local', keys: [APP_SETTINGS_KEY] },
    { id: 'quickPrompts', label: '快捷提示词', desc: '输入区快捷提示列表', kind: 'local', keys: ['quick_prompts'] },
    { id: 'mcp', label: 'MCP 工具', desc: 'MCP 全局设置、自定义工具、内置工具启停与排序', kind: 'local', keys: ['ai-chat-mcp-settings-v1', 'ai-chat-mcp-custom-tools-v1', 'ai-chat-mcp-tool-states-v1'] },
    { id: 'dbConnections', label: '数据库连接', desc: '数据库连接配置与排序', kind: 'dbConnections', sensitive: true, sensitiveHint: '含数据库账号密码' },
    { id: 'draw', label: 'AI 绘图工作台', desc: '绘图页 API、自定义提示词与生成历史', kind: 'local', keys: ['ai_flow_apis', 'ai_flow_prompts', 'ai_flow_history'], sensitive: true, sensitiveHint: '含绘图 API Key' },
    { id: 'uiPrefs', label: '外观与界面偏好', desc: '主题、外观配色、沉浸阅读风格、列表视图等', kind: 'local', keys: ['app-theme', 'app_appearance_settings', 'ruthless_immersive_style', 'ruthless_immersive_mode_enabled', 'historyViewMode', 'ruthless_summary_table_row_lines', 'ruthless_simulate_stats_collapsed', 'ai-chat-message-limit'] },
    { id: 'syncPrefs', label: '云同步连接偏好', desc: '服务器地址、用户名、设备名、AI 中转开关（不含令牌/密钥/设备身份）', kind: 'syncPrefs', lockedStrategy: RESTORE_STRATEGY.MERGE, lockedHint: '仅写入连接偏好，保留本机设备身份' }
];

/** 模块ID → 定义 的快速索引 */
const MODULE_MAP = Object.fromEntries(BACKUP_MODULES.map(m => [m.id, m]));

/* -------------------------------------------------------------------------- */
/*                               通用小工具函数                                 */
/* -------------------------------------------------------------------------- */

/**
 * 字节数格式化为可读字符串
 * @param {number} bytes - 字节数
 * @returns {string} 如 "12.3 KB"
 */
export function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

/**
 * 生成文件名用的本地时间戳（不使用正则，避免违反 regex.js 集中管理规范）
 * @returns {string} 如 "2026-11-28_14-05-09"
 */
export function buildFileTimestamp() {
    const d = new Date();
    const p = (v) => String(v).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

/**
 * 判断是否为普通对象（排除数组与 null）
 * @param {*} v - 任意值
 * @returns {boolean}
 */
function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 字符串的 UTF-8 字节长度
 * — 为什么这么写 —
 * 1. 会话体积展示与 300MB 大体积提醒必须以字节数为准：中文占 3 字节，
 *    用字符串 length（UTF-16 码元数）会把中文为主的数据低估近一半，提醒阈值形同虚设；
 * 2. 不用 TextEncoder.encode()：它会为每条会话额外分配一整块字节数组（单会话可达几十 MB），
 *    这里只需要长度，按码元逐个累加即可，零额外内存。
 * @param {string} text - 文本
 * @returns {number} 字节数
 */
function utf8ByteLength(text) {
    let bytes = 0;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code < 0x80) bytes += 1;
        else if (code < 0x800) bytes += 2;
        else if (code >= 0xD800 && code <= 0xDBFF) { bytes += 4; i++; } // 代理对（如 Emoji）合计 4 字节
        else bytes += 3;
    }
    return bytes;
}

/**
 * 安全解析 JSON 字符串
 * @param {string|null} raw - 原始字符串
 * @returns {*} 解析结果，失败返回 undefined
 */
function safeParse(raw) {
    if (raw === null || raw === undefined) return undefined;
    try {
        return JSON.parse(raw);
    } catch (_) {
        return undefined;
    }
}

/**
 * 获取 JSZip 构造器（本地 libs/jszip.min.js 已在 index.html 中 defer 加载，内网可用）
 * @returns {Function}
 */
function getJSZip() {
    if (typeof window === 'undefined' || !window.JSZip) {
        throw new Error('压缩库 JSZip 尚未加载完成，请稍后重试');
    }
    return window.JSZip;
}

/**
 * 根据 MIME 推断头像文件扩展名
 * @param {string} mime - Blob.type
 * @returns {string}
 */
function extFromMime(mime) {
    const map = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
    return map[mime] || 'bin';
}

/**
 * 头像存储 key（xxx_full / xxx_thumb）还原为 baseId（用字符串截取而非正则，遵循 regex.js 集中管理规范）
 * @param {string} key - 存储 key
 * @returns {string}
 */
function toAvatarBaseId(key) {
    if (key.endsWith('_full')) return key.slice(0, -'_full'.length);
    if (key.endsWith('_thumb')) return key.slice(0, -'_thumb'.length);
    return key;
}

/* -------------------------------------------------------------------------- */
/*                              IndexedDB 原子操作                              */
/* -------------------------------------------------------------------------- */

/**
 * 创建进度上报器
 * — 为什么这么写 —
 * 进度回调最终要刷 DOM，打包/恢复过程中可能每毫秒触发一次（逐会话回调），
 * 不节流会造成大量无效重绘；这里只在整数百分比或文案真正变化时才回调。
 * 回调异常必须吞掉：进度展示是辅助功能，绝不能反过来影响备份主流程。
 * @param {Function} [onProgress] - 进度回调，参数为 { percent, text }
 * @returns {(percent: number, text?: string) => void}
 */
function createProgressReporter(onProgress) {
    if (typeof onProgress !== 'function') return () => {};
    let lastPercent = -1;
    let lastText = '';
    return function report(percent, text = '') {
        const clamped = Math.min(100, Math.max(0, Number(percent) || 0));
        const floor = Math.floor(clamped);
        if (floor === lastPercent && text === lastText) return;
        lastPercent = floor;
        lastText = text;
        try {
            onProgress({ percent: clamped, text });
        } catch (_) {}
    };
}

/**
 * 读取 store 总条数（用于估算进度分母）
 * @param {string} storeName - store 名
 * @returns {Promise<number>}
 */
async function idbCount(storeName) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
        const req = db.transaction([storeName], 'readonly').objectStore(storeName).count();
        req.onsuccess = (e) => resolve(e.target.result || 0);
        req.onerror = (e) => reject(e.target.error);
    });
}

/**
 * 读取某个 store 的全部 key-value
 * @param {string} storeName - store 名
 * @returns {Promise<Array<{key: *, value: *}>>}
 */
async function idbGetAllEntries(storeName) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
        const result = [];
        const tx = db.transaction([storeName], 'readonly');
        const req = tx.objectStore(storeName).openCursor();
        req.onsuccess = (e) => {
            const cursor = e.target.result;
            if (cursor) {
                result.push({ key: cursor.key, value: cursor.value });
                cursor.continue();
            } else {
                resolve(result);
            }
        };
        req.onerror = (e) => reject(e.target.error);
    });
}

/**
 * 读取单个 key 的值
 * @param {string} storeName - store 名
 * @param {*} key - 键
 * @returns {Promise<*>}
 */
async function idbGet(storeName, key) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
        const req = db.transaction([storeName], 'readonly').objectStore(storeName).get(key);
        req.onsuccess = (e) => resolve(e.target.result);
        req.onerror = (e) => reject(e.target.error);
    });
}

/**
 * 在单个事务内批量写入/删除/清空
 * — 为什么这么写 —
 * 同一 store 的所有变更放在同一事务中，任一失败整体回滚，避免恢复到一半留下半残数据。
 * @param {string} storeName - store 名
 * @param {{ clear?: boolean, deletes?: Array<*>, puts?: Array<{key?: *, value: *}> }} ops - 操作集合
 * @returns {Promise<void>}
 */
async function idbBatch(storeName, { clear = false, deletes = [], puts = [] }) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction([storeName], 'readwrite');
        const store = tx.objectStore(storeName);
        if (clear) store.clear();
        deletes.forEach(k => store.delete(k));
        // worldbook_store 使用 keyPath，put 时不能再传外部 key
        puts.forEach(({ key, value }) => (key === undefined ? store.put(value) : store.put(value, key)));
        tx.oncomplete = () => resolve();
        tx.onerror = (e) => reject(e.target.error);
        tx.onabort = (e) => reject(e.target.error || new Error('IndexedDB 事务被中止'));
    });
}

/* -------------------------------------------------------------------------- */
/*                                数据采集层                                    */
/* -------------------------------------------------------------------------- */

/**
 * 用游标逐条遍历全部正式会话（排除回收站软删除会话）
 * — 为什么这么写 —
 * 不再一次性把全部会话读成一个大对象：会话数据动辄上百 MB，一次性 materialize 会内存翻倍。
 * 游标逐条吐出，调用方在回调里就地处理（统计、写 zip），不必同时持有全部会话对象。
 * 注意：onEach 回调必须同步执行！回调里 await 会让 IndexedDB 事务提前提交，
 * 后续 cursor.continue() 时事务已失活，遍历会中断或抛错。
 * @param {(key: string, value: Object) => void} onEach - 同步回调
 * @returns {Promise<void>}
 */
async function forEachActiveConversation(onEach) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction([CONVERSATIONS_STORE], 'readonly');
        const req = tx.objectStore(CONVERSATIONS_STORE).openCursor();
        req.onsuccess = (e) => {
            const cursor = e.target.result;
            if (!cursor) return;
            const key = cursor.key;
            const value = cursor.value;
            // all_conversations 为旧版总账迁移残留，isDeleted 为回收站数据，均不进入备份
            if (typeof key === 'string' && key !== 'all_conversations' && isPlainObject(value) && !value.isDeleted) {
                onEach(key, value);
            }
            cursor.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = (e) => reject(e.target.error);
        tx.onabort = (e) => reject(e.target.error || new Error('IndexedDB 事务被中止'));
    });
}

/**
 * 收集被引用的头像 baseId（用户头像 + 正式会话头像）
 * — 为什么这么写 —
 * 只备份仍被引用的头像，避免把历史更换遗留的孤儿 Blob 打进备份包造成体积膨胀。
 * 会话头像 id 由调用方在遍历会话时顺手收集传进来，避免为了头像再遍历一遍大 store。
 * @param {Array<string>} convAvatarIds - 遍历会话时收集到的会话头像 id 数组
 * @returns {Array<string>} 去重后的 baseId 列表
 */
function collectReferencedAvatarIds(convAvatarIds) {
    const ids = new Set();
    const appSettings = safeParse(localStorage.getItem(APP_SETTINGS_KEY)) || {};
    if (appSettings.userAvatar && appSettings.userAvatar.type === 'indexeddb' && appSettings.userAvatar.id) {
        ids.add(appSettings.userAvatar.id);
    }
    (Array.isArray(convAvatarIds) ? convAvatarIds : []).forEach(id => { if (id) ids.add(id); });
    return Array.from(ids);
}

/**
 * 从会话对象中提取被引用的头像 id（type 为 indexeddb 才算）
 * @param {Object} conv - 会话对象
 * @returns {string|null}
 */
function conversationAvatarId(conv) {
    return conv && conv.avatar && conv.avatar.type === 'indexeddb' && conv.avatar.id ? conv.avatar.id : null;
}

/**
 * 按 baseId 读取头像 Blob（原图 + 缩略图），缺失的自动跳过
 * @param {Array<string>} baseIds - 头像 baseId 列表
 * @returns {Promise<Array<{key: string, blob: Blob}>>}
 */
export async function readAvatarBlobs(baseIds) {
    const list = [];
    for (const baseId of baseIds) {
        for (const suffix of ['_full', '_thumb']) {
            const key = `${baseId}${suffix}`;
            try {
                const blob = await idbGet(AVATARS_STORE, key);
                if (blob instanceof Blob) list.push({ key, blob });
            } catch (e) {
                console.warn('[backup-archive] 读取头像失败:', key, e);
            }
        }
    }
    return list;
}

/**
 * 读取 LocalStorage 白名单 key 的原始字符串快照
 * @param {Array<string>} keys - key 白名单
 * @returns {Object<string, string|null>}
 */
function readLocalKeys(keys) {
    const snapshot = {};
    keys.forEach(k => { snapshot[k] = localStorage.getItem(k); });
    return snapshot;
}

/**
 * 读取单个模块的待备份数据（会话模块走单文件拆分，不在此处处理）
 * @param {Object} mod - 模块定义
 * @returns {Promise<{ data: *, count: number }>}
 */
async function readModuleData(mod) {
    switch (mod.kind) {
        case 'worldBook': {
            const entries = await idbGetAllEntries(WORLDBOOK_STORE);
            const items = {};
            entries.forEach(({ value }) => { if (value && value.id) items[value.id] = value; });
            return { data: { items }, count: Object.keys(items).length };
        }
        case 'dbConnections': {
            const items = (await idbGet(DB_CONNECTIONS_STORE, DB_CONNECTIONS_KEY)) || {};
            return { data: { items }, count: Object.keys(items).length };
        }
        case 'syncPrefs': {
            const settings = safeParse(localStorage.getItem(SYNC_SETTINGS_KEY)) || {};
            const prefs = {};
            SYNC_PREF_FIELDS.forEach(f => { if (settings[f] !== undefined) prefs[f] = settings[f]; });
            return { data: { prefs }, count: Object.keys(prefs).length };
        }
        case 'local': {
            const keys = readLocalKeys(mod.keys);
            // 计数按“实际条目”统计：对象取键数、数组取长度、标量计 1，便于用户直观判断备份内容
            const count = Object.values(keys).reduce((sum, raw) => {
                if (raw === null) return sum;
                const parsed = safeParse(raw);
                if (Array.isArray(parsed)) return sum + parsed.length;
                if (isPlainObject(parsed) && mod.keys.length === 1) return sum + Object.keys(parsed).length;
                return sum + 1;
            }, 0);
            return { data: { keys }, count };
        }
        default:
            return { data: null, count: 0 };
    }
}

/**
 * 统计备份弹窗所需的各模块概况（数量 / 体积 / 头像缺失引用）
 * — 为什么这么写 —
 * 会话只遍历一次，同步统计数量、体积并收集头像引用，避免反复扫描大 store。
 * @returns {Promise<Array<{ id: string, count: number, size?: number, missingIds?: Array<string> }>>}
 */
export async function collectBackupSummary() {
    // 单次游标遍历：统计会话数、体积（UTF-8 字节数），顺手收集会话头像 id
    let convCount = 0;
    let convSize = 0;
    const convAvatarIds = [];
    await forEachActiveConversation((key, value) => {
        convCount++;
        convSize += utf8ByteLength(JSON.stringify(value));
        const avatarId = conversationAvatarId(value);
        if (avatarId) convAvatarIds.push(avatarId);
    });

    const summary = [];
    for (const mod of BACKUP_MODULES) {
        if (mod.kind === 'conversations') {
            summary.push({ id: mod.id, count: convCount, size: convSize });
            continue;
        }
        if (mod.kind === 'avatars') {
            const refs = collectReferencedAvatarIds(convAvatarIds);
            const blobs = await readAvatarBlobs(refs);
            const size = blobs.reduce((s, b) => s + b.blob.size, 0);
            // 一个头像对应原图+缩略图两份 Blob，展示数量按“张”计
            const count = new Set(blobs.map(b => toAvatarBaseId(b.key))).size;
            // 引用存在但原图和缩略图一份都没读到的，属于源数据已缺失（悬空引用），导出时会静默跳过，
            // 必须提前告诉用户，避免“明明显示有头像，备份恢复后却丢了”的困惑
            const foundBaseIds = new Set(blobs.map(b => toAvatarBaseId(b.key)));
            const missingIds = refs.filter(id => !foundBaseIds.has(id));
            if (missingIds.length > 0) {
                console.warn('[backup-archive] 以下头像引用缺失图片文件，备份时将跳过:', missingIds);
            }
            summary.push({ id: mod.id, count, size, missingIds });
            continue;
        }
        const { count } = await readModuleData(mod);
        summary.push({ id: mod.id, count });
    }
    return summary;
}

/* -------------------------------------------------------------------------- */
/*                                 打包导出层                                   */
/* -------------------------------------------------------------------------- */

/**
 * 把头像 Blob 写入 zip 的 avatars/ 目录，并返回 manifest 头像清单
 * @param {Object} zip - JSZip 实例
 * @param {Array<{key: string, blob: Blob}>} blobs - 头像列表
 * @returns {Array<{key: string, path: string, type: string, size: number}>}
 */
function appendAvatarsToZip(zip, blobs) {
    return blobs.map(({ key, blob }) => {
        const path = `avatars/${key}.${extFromMime(blob.type)}`;
        zip.file(path, blob);
        return { key, path, type: blob.type || 'application/octet-stream', size: blob.size };
    });
}

/**
 * 构建全量备份 zip
 * @param {Array<string>} selectedIds - 选中的模块ID
 * @param {{ onProgress?: Function }} [options] - 进度回调（{ percent, text }）
 * @returns {Promise<{ blob: Blob, fileName: string, manifest: Object }>}
 */
export async function buildFullBackupZip(selectedIds, { onProgress } = {}) {
    const report = createProgressReporter(onProgress);
    const JSZip = getJSZip();
    const selected = BACKUP_MODULES.filter(m => selectedIds.includes(m.id));
    if (selected.length === 0) throw new Error('请至少选择一个备份模块');
    report(0, '正在读取会话...');

    const zip = new JSZip();
    const manifest = {
        format: BACKUP_FORMAT,
        schemaVersion: BACKUP_SCHEMA_VERSION,
        type: BACKUP_TYPE.FULL,
        createdAt: new Date().toISOString(),
        modules: {},
        avatars: []
    };

    // — 为什么会话按单文件拆分打包 —
    // 旧方案把全部会话拼成一个大 JSON 字符串再写入 zip，几百 MB 数据时字符串拼接 + JSZip 内部
    // 拷贝会让内存翻好几倍，手机端直接 OOM 失败。改为每个会话一个独立小文件，
    // 在游标回调里同步写入 zip（zip.file 是同步的）。不再出现单个超大字符串（V8 单串长度有上限），
    // 也不必同时持有全部会话对象；但 JSZip 在 generateAsync 前仍会持有各会话的 JSON 文本。
    const needConversations = selected.some(m => m.kind === 'conversations');
    const needAvatars = selected.some(m => m.kind === 'avatars');
    const convItems = [];
    const convAvatarIds = [];
    let convSize = 0;
    if (needConversations || needAvatars) {
        // 进度分母用 store 总条数（含回收站与总账残留，只是估算，略有偏差可接受）
        const total = Math.max(1, await idbCount(CONVERSATIONS_STORE));
        let index = 0;
        await forEachActiveConversation((key, value) => {
            // 回调必须同步：await 会让 IndexedDB 游标事务提前提交（见 forEachActiveConversation 注释）
            const avatarId = conversationAvatarId(value);
            if (avatarId) convAvatarIds.push(avatarId);
            if (needConversations) {
                const text = JSON.stringify(value);
                const file = `${CONVERSATIONS_DIR}${String(index + 1).padStart(5, '0')}.json`;
                zip.file(file, text);
                convItems.push({ id: key, file });
                convSize += utf8ByteLength(text);
                index++;
                report(40 * index / total, `正在打包会话（已 ${index} 个）`);
            }
        });
        report(40, '正在打包会话');
    } else {
        report(40, '正在打包配置');
    }

    report(42, '正在打包头像与配置...');
    for (const mod of selected) {
        if (mod.kind === 'conversations') {
            manifest.modules[mod.id] = { count: convItems.length, size: convSize, items: convItems };
            continue;
        }
        if (mod.kind === 'avatars') {
            const blobs = await readAvatarBlobs(collectReferencedAvatarIds(convAvatarIds));
            manifest.avatars = appendAvatarsToZip(zip, blobs);
            // count 按“张”计（去重后的 baseId），与弹窗展示口径一致；manifest.avatars 清单仍是原图/缩略图各一条
            const count = new Set(blobs.map(b => toAvatarBaseId(b.key))).size;
            manifest.modules[mod.id] = { count, size: blobs.reduce((s, b) => s + b.blob.size, 0) };
            continue;
        }
        const { data, count } = await readModuleData(mod);
        const file = `data/${mod.id}.json`;
        zip.file(file, JSON.stringify(data));
        manifest.modules[mod.id] = { count, file };
    }

    zip.file('manifest.json', JSON.stringify(manifest, null, 2));
    // 压缩是最耗时的阶段（大体积数据占 55% 进度权重），JSZip 自带 percent 回调直接映射
    const blob = await zip.generateAsync(
        { type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } },
        (meta) => report(45 + meta.percent * 0.55, `正在压缩 ${Math.floor(meta.percent)}%`)
    );
    report(100, '打包完成');
    return { blob, fileName: `ruthless-backup-${buildFileTimestamp()}.zip`, manifest };
}

/**
 * 导出成功后记录备份时间戳，供备份健康度提醒判断
 * — 为什么这么写 —
 * 只有真正包含会话时才刷新“全量备份时间”，只勾了配置类模块时仅刷新“配置备份时间”，避免虚假安全感。
 * @param {Array<string>} selectedIds - 已导出的模块ID
 */
export function recordBackupTimestamps(selectedIds) {
    const now = String(Date.now());
    try {
        if (selectedIds.includes('conversations')) localStorage.setItem(BACKUP_TIME_KEYS.FULL, now);
        if (selectedIds.some(id => !['conversations', 'hideSummary', 'avatars'].includes(id))) {
            localStorage.setItem(BACKUP_TIME_KEYS.CONFIG, now);
        }
    } catch (_) {}
}

/**
 * 触发浏览器下载 Blob
 * @param {Blob} blob - 文件内容
 * @param {string} fileName - 文件名
 */
export function downloadBlobFile(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    // 大文件立即 revoke 在部分浏览器会中断下载，延迟释放
    setTimeout(() => URL.revokeObjectURL(url), 3000);
}

/**
 * 构建单会话 zip（会话 JSON + 会话头像）
 * @param {Object} convData - buildSingleConversationData 组装好的会话数据
 * @returns {Promise<Blob>}
 */
export async function buildSingleConversationZip(convData) {
    const JSZip = getJSZip();
    const zip = new JSZip();
    const avatarId = convData && convData.avatar && convData.avatar.type === 'indexeddb' ? convData.avatar.id : null;
    const blobs = avatarId ? await readAvatarBlobs([avatarId]) : [];
    const manifest = {
        format: BACKUP_FORMAT,
        schemaVersion: BACKUP_SCHEMA_VERSION,
        type: BACKUP_TYPE.SINGLE_CONVERSATION,
        createdAt: new Date().toISOString(),
        conversationFile: 'conversation.json',
        avatars: appendAvatarsToZip(zip, blobs)
    };
    zip.file('conversation.json', JSON.stringify(convData, null, 2));
    zip.file('manifest.json', JSON.stringify(manifest, null, 2));
    return zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}

/**
 * 计算指定会话头像的体积（用于单会话导出弹窗红字提示）
 * @param {Object} conversation - 会话对象
 * @returns {Promise<number>} 字节数，无头像返回 0
 */
export async function getConversationAvatarSize(conversation) {
    const avatarId = conversation && conversation.avatar && conversation.avatar.type === 'indexeddb' ? conversation.avatar.id : null;
    if (!avatarId) return 0;
    const blobs = await readAvatarBlobs([avatarId]);
    return blobs.reduce((s, b) => s + b.blob.size, 0);
}

/* -------------------------------------------------------------------------- */
/*                                 解析与恢复层                                 */
/* -------------------------------------------------------------------------- */

/**
 * 判断文件是否为 zip（扩展名或 MIME）
 * @param {File} file - 文件
 * @returns {boolean}
 */
export function isZipFile(file) {
    if (!file) return false;
    const name = (file.name || '').toLowerCase();
    return name.endsWith('.zip') || file.type === 'application/zip' || file.type === 'application/x-zip-compressed';
}

/**
 * 解析本应用生成的 zip 备份包
 * @param {File|Blob} file - zip 文件
 * @returns {Promise<{ zip: Object, manifest: Object }>}
 */
export async function parseBackupZip(file) {
    const JSZip = getJSZip();
    let zip;
    try {
        zip = await JSZip.loadAsync(file);
    } catch (e) {
        throw new Error('无法解压该文件，可能不是有效的 zip 压缩包');
    }
    const manifestFile = zip.file('manifest.json');
    if (!manifestFile) throw new Error('压缩包中缺少 manifest.json，不是本应用的备份包');
    const manifest = safeParse(await manifestFile.async('string'));
    if (!isPlainObject(manifest) || manifest.format !== BACKUP_FORMAT) {
        throw new Error('备份包格式标识不匹配，不是本应用的备份包');
    }
    if (Number(manifest.schemaVersion) > BACKUP_SCHEMA_VERSION) {
        throw new Error('备份包由更高版本生成，请先升级本应用后再恢复');
    }
    return { zip, manifest };
}

/**
 * 将 zip 中的头像 Blob 写回 IndexedDB（按 key 覆盖写入，不删除本地其他头像）
 * @param {Object} zip - JSZip 实例
 * @param {Array<Object>} avatarList - manifest.avatars
 * @returns {Promise<number>} 写入数量
 */
async function restoreAvatarsFromZip(zip, avatarList, tick) {
    const puts = [];
    const list = Array.isArray(avatarList) ? avatarList : [];
    let index = 0;
    for (const item of list) {
        index++;
        // 进度按清单条数推进：即使该条不合法/缺文件被跳过，也要占一个单元，否则进度会卡住
        if (typeof tick === 'function') tick(`正在恢复头像 ${index}/${list.length}`);
        // 只接受 xxx_full / xxx_thumb 形式的 key，防止伪造 key 写入异常数据
        if (!item || typeof item.key !== 'string' || !(item.key.endsWith('_full') || item.key.endsWith('_thumb'))) continue;
        const entry = zip.file(item.path);
        if (!entry) continue;
        const buffer = await entry.async('arraybuffer');
        puts.push({ key: item.key, value: new Blob([buffer], { type: item.type || 'application/octet-stream' }) });
    }
    if (puts.length > 0) await idbBatch(AVATARS_STORE, { puts });
    return puts.length;
}

/**
 * 单会话 zip：读取会话 JSON 文本，交由原有会话导入预览流程处理
 * @param {{ zip: Object, manifest: Object }} parsed - parseBackupZip 结果
 * @returns {Promise<string>} 会话 JSON 字符串
 */
export async function readSingleConversationJson({ zip, manifest }) {
    const convFile = zip.file(manifest.conversationFile || 'conversation.json');
    if (!convFile) throw new Error('压缩包中缺少会话数据文件');
    return convFile.async('string');
}

/**
 * 单会话 zip：在用户确认导入后再写回头像
 * — 为什么这么写 —
 * 预览阶段用户可能取消导入，延后到确认导入时才写 IndexedDB，避免残留无主头像 Blob。
 * 头像 ID 带时间戳全局唯一，即使导入时会话被重命名为副本，头像引用依旧有效。
 * @param {{ zip: Object, manifest: Object }} parsed - parseBackupZip 结果
 * @returns {Promise<number>} 写入的头像文件数
 */
export function restoreSingleConversationAvatars({ zip, manifest }) {
    return restoreAvatarsFromZip(zip, manifest.avatars);
}

/**
 * 合并两个 LocalStorage 原始值
 * — 为什么这么写 —
 * 键/元素顺序必须以备份为准、备份在前本地独有在后：
 * 新设备启动时会先写入默认角色/默认快捷提示词，若按"本地在前"合并，
 * 恢复后用户精心调整过的顺序会被默认值挤到后面打散，体验不可接受。
 * 冲突的键/元素取值仍以备份为准（备份是用户主动导出的权威快照）。
 * @param {string|null} localRaw - 本地原始字符串
 * @param {string|null} backupRaw - 备份原始字符串
 * @returns {string|null}
 */
function mergeRawValue(localRaw, backupRaw) {
    if (backupRaw === null || backupRaw === undefined) return localRaw;
    const local = safeParse(localRaw);
    const backup = safeParse(backupRaw);
    if (isPlainObject(local) && isPlainObject(backup)) {
        // 对象浅合并：先铺备份（保留备份键序），再追加本地独有的键，JS 对象保持插入顺序
        const merged = { ...backup };
        Object.keys(local).forEach(k => {
            if (!Object.prototype.hasOwnProperty.call(backup, k)) merged[k] = local[k];
        });
        return JSON.stringify(merged);
    }
    if (Array.isArray(local) && Array.isArray(backup)) {
        const allHaveId = [...local, ...backup].every(it => isPlainObject(it) && it.id !== undefined);
        if (allHaveId) {
            // 数组元素全带 id：备份数组原样在前，本地独有 id 的元素追加在后
            const backupIds = new Set(backup.map(it => it.id));
            return JSON.stringify([...backup, ...local.filter(it => !backupIds.has(it.id))]);
        }
        // 数组元素无 id：拼接去重，备份在前
        const seen = new Set();
        const merged = [...backup, ...local].filter(it => {
            const sig = JSON.stringify(it);
            if (seen.has(sig)) return false;
            seen.add(sig);
            return true;
        });
        return JSON.stringify(merged);
    }
    return backupRaw;
}

/**
 * 过滤出合法的会话清单项（恢复与进度单元计数共用，保证两处口径一致）
 * 只接受：id 是非空字符串、排除总账残留 key、file 必须位于会话目录内（防伪造路径）
 * @param {*} items - manifest.modules.conversations.items
 * @returns {Array<{id: string, file: string}>}
 */
function filterValidConversationItems(items) {
    if (!Array.isArray(items)) return [];
    return items.filter(it =>
        it && typeof it.id === 'string' && it.id && it.id !== 'all_conversations' &&
        typeof it.file === 'string' && it.file.startsWith(CONVERSATIONS_DIR)
    );
}

/**
 * 从 zip 恢复会话模块（单文件拆分结构，分批事务写入）
 * — 为什么这么写 —
 * 1. 每 CONVERSATION_RESTORE_BATCH 条一组共用一次事务：既避免单条事务的开销，
 *    又避免几百 MB 数据挤在一个事务里造成内存峰值；
 * 2. 覆盖模式的删除放在全部写入完成之后：若中途失败，本地原有数据还在，
 *    不会出现"新的没写进去、旧的先删光了"的最坏局面；
 * 3. 单个文件缺失/损坏只跳过并计数，其余照常恢复，最后统一报错告知用户实际恢复了多少。
 * @param {Object} zip - JSZip 实例
 * @param {Object} info - manifest.modules.conversations
 * @param {boolean} overwrite - 是否覆盖模式
 * @param {(text: string, advance?: boolean) => void} [tick] - 进度回调：每解析完一个会话调用一次；
 *        advance 为 false 时只更新文案不占单元（用于覆盖模式的清理步骤）
 * @returns {Promise<number>} 写入条数
 */
async function restoreConversationsFromZip(zip, info, overwrite, tick) {
    if (!info || !Array.isArray(info.items)) {
        throw new Error('备份包会话清单缺失或为测试期旧结构，请重新导出备份');
    }
    const items = filterValidConversationItems(info.items);

    let written = 0;
    let broken = 0;
    let parsed = 0;
    for (let start = 0; start < items.length; start += CONVERSATION_RESTORE_BATCH) {
        const batch = items.slice(start, start + CONVERSATION_RESTORE_BATCH);
        const puts = [];
        for (const it of batch) {
            const entry = zip.file(it.file);
            const conv = entry ? safeParse(await entry.async('string')) : undefined;
            parsed++;
            // 不论成功还是损坏都推进一个进度单元，否则损坏文件会让进度卡住
            if (typeof tick === 'function') tick(`正在恢复会话 ${parsed}/${items.length}`);
            if (!isPlainObject(conv)) {
                broken++;
                continue;
            }
            puts.push({ key: it.id, value: conv });
        }
        if (puts.length > 0) {
            await idbBatch(CONVERSATIONS_STORE, { puts });
            written += puts.length;
        }
    }

    if (overwrite) {
        // 清理步骤不占进度单元（耗时通常很短），只更新文案让用户知道没有卡住
        if (typeof tick === 'function') tick('正在清理本地多余会话...', false);
        // 删除放最后：覆盖模式下本地有、备份没有的正式会话才清除；回收站会话保持不动
        const backupIds = new Set(items.map(it => it.id));
        const deletes = [];
        await forEachActiveConversation((key) => {
            if (!backupIds.has(key)) deletes.push(key);
        });
        if (deletes.length > 0) await idbBatch(CONVERSATIONS_STORE, { deletes });
    }

    if (broken > 0) {
        throw new Error(`${broken} 个会话文件缺失或损坏已跳过，其余 ${written} 个已恢复`);
    }
    return written;
}

/**
 * 读取 zip 中某模块的数据文件
 * @param {Object} zip - JSZip 实例
 * @param {Object} info - manifest.modules[id]
 * @returns {Promise<Object|null>}
 */
async function readModuleFile(zip, info) {
    if (!info || typeof info.file !== 'string') return null;
    const entry = zip.file(info.file);
    if (!entry) return null;
    const data = safeParse(await entry.async('string'));
    return isPlainObject(data) ? data : null;
}

/**
 * 恢复单个模块
 * @param {Object} mod - 模块定义
 * @param {Object} zip - JSZip 实例
 * @param {Object} manifest - 备份清单
 * @param {string} strategy - 恢复策略
 * @returns {Promise<number>} 写入条目数
 */
async function restoreModule(mod, zip, manifest, strategy, tick) {
    const overwrite = (mod.lockedStrategy || strategy) === RESTORE_STRATEGY.OVERWRITE;

    if (mod.kind === 'avatars') return restoreAvatarsFromZip(zip, manifest.avatars, tick);
    if (mod.kind === 'conversations') return restoreConversationsFromZip(zip, manifest.modules[mod.id], overwrite, tick);

    const data = await readModuleFile(zip, manifest.modules[mod.id]);
    if (!data) return 0;

    switch (mod.kind) {
        case 'worldBook': {
            const items = isPlainObject(data.items) ? data.items : {};
            const entries = Object.values(items).filter(e => isPlainObject(e) && e.id);
            await idbBatch(WORLDBOOK_STORE, { clear: overwrite, puts: entries.map(value => ({ value })) });
            // 同步刷新 LocalStorage 镜像，防止 IndexedDB 为空时启动迁移把旧镜像“复活”
            const finalEntries = await idbGetAllEntries(WORLDBOOK_STORE);
            const mirror = {};
            finalEntries.forEach(({ value }) => { if (value && value.id) mirror[value.id] = value; });
            localStorage.setItem(WORLDBOOK_MIRROR_KEY, JSON.stringify(mirror));
            return entries.length;
        }
        case 'dbConnections': {
            const items = isPlainObject(data.items) ? data.items : {};
            const local = overwrite ? {} : ((await idbGet(DB_CONNECTIONS_STORE, DB_CONNECTIONS_KEY)) || {});
            await idbBatch(DB_CONNECTIONS_STORE, { puts: [{ key: DB_CONNECTIONS_KEY, value: { ...local, ...items } }] });
            return Object.keys(items).length;
        }
        case 'syncPrefs': {
            const prefs = isPlainObject(data.prefs) ? data.prefs : {};
            const current = safeParse(localStorage.getItem(SYNC_SETTINGS_KEY)) || {};
            const next = { ...current };
            // 只写入白名单字段，deviceId / userId / 令牌永远保留本机原值
            SYNC_PREF_FIELDS.forEach(f => { if (prefs[f] !== undefined) next[f] = prefs[f]; });
            localStorage.setItem(SYNC_SETTINGS_KEY, JSON.stringify(next));
            return Object.keys(prefs).length;
        }
        case 'local': {
            const keys = isPlainObject(data.keys) ? data.keys : {};
            let written = 0;
            // 只遍历模块定义中的白名单 key，忽略备份包里的任何额外 key
            mod.keys.forEach(k => {
                if (!Object.prototype.hasOwnProperty.call(keys, k)) return;
                const backupRaw = typeof keys[k] === 'string' ? keys[k] : null;
                if (overwrite) {
                    if (backupRaw === null) localStorage.removeItem(k);
                    else localStorage.setItem(k, backupRaw);
                } else {
                    const merged = mergeRawValue(localStorage.getItem(k), backupRaw);
                    if (merged !== null) localStorage.setItem(k, merged);
                }
                if (backupRaw !== null) written++;
            });
            return written;
        }
        default:
            return 0;
    }
}

/**
 * 按模块计划执行全量恢复
 * — 进度为什么按"单元"计 —
 * 会话恢复耗时与条数成正比，其余模块基本是一次性读写；若按模块均分进度，
 * 会话模块会长期占据某一个固定百分比不动，看起来像卡死。
 * 因此会话每条 1 单元、头像每文件 1 单元、其余模块各 1 单元，失败模块剩余单元直接补满。
 * @param {{ zip: Object, manifest: Object }} parsed - parseBackupZip 结果
 * @param {Object<string, string>} plan - 模块ID → 恢复策略（只包含勾选的模块）
 * @param {{ onProgress?: Function }} [options] - 进度回调（{ percent, text }）
 * @returns {Promise<{ results: Array<{id: string, label: string, written: number}>, errors: Array<{id: string, label: string, message: string}> }>}
 */
export async function restoreFullBackup({ zip, manifest }, plan, { onProgress } = {}) {
    const report = createProgressReporter(onProgress);
    const results = [];
    const errors = [];

    // 先算各模块单元数（与实际恢复使用同一套过滤口径，避免进度超过 100% 或走不满）
    const entries = Object.entries(plan).filter(([id]) => MODULE_MAP[id] && manifest.modules && manifest.modules[id]);
    const unitMap = {};
    let totalUnits = 0;
    entries.forEach(([id]) => {
        const mod = MODULE_MAP[id];
        let units = 1;
        if (mod.kind === 'conversations') {
            units = filterValidConversationItems(manifest.modules[id] && manifest.modules[id].items).length;
        } else if (mod.kind === 'avatars') {
            units = Array.isArray(manifest.avatars) ? manifest.avatars.length : 0;
        }
        unitMap[id] = units;
        totalUnits += units;
    });
    totalUnits = Math.max(1, totalUnits);
    let doneUnits = 0;

    for (const [id, strategy] of entries) {
        const mod = MODULE_MAP[id];
        const doneBefore = doneUnits;
        // tick：推进一个单元并刷新进度；advance=false 只换文案（如覆盖模式的清理步骤）
        const tick = (text, advance = true) => {
            if (advance) doneUnits++;
            report(doneUnits / totalUnits * 100, text);
        };
        try {
            // 会话/头像模块在内部逐条 tick；其余模块一次性读写，开始前先报文案
            if (mod.kind !== 'conversations' && mod.kind !== 'avatars') {
                report(doneUnits / totalUnits * 100, `正在恢复：${mod.label}`);
            }
            const written = await restoreModule(mod, zip, manifest, strategy, tick);
            // 非逐条模块完成后补满本模块单元（通常就是 1 个）
            if (mod.kind !== 'conversations' && mod.kind !== 'avatars') {
                doneUnits = doneBefore + unitMap[id];
                report(doneUnits / totalUnits * 100, `正在恢复：${mod.label}`);
            }
            results.push({ id, label: mod.label, written });
        } catch (e) {
            console.error(`[backup-archive] 恢复模块 ${id} 失败:`, e);
            errors.push({ id, label: mod.label, message: e && e.message ? e.message : String(e) });
            // 失败模块剩余单元直接补满，保证后续模块进度连续、最终能走完
            doneUnits = doneBefore + unitMap[id];
        }
    }
    // — 为什么恢复后要回写备份时间 —
    // 新设备恢复完成后，备份健康度提醒按 last_full_backup_time 判断"距上次备份多久"，
    // 若不写入，恢复完立刻弹"15 天未备份"横幅，而这台设备明明刚刚才从最新备份恢复，属于误报。
    // 只有会话模块恢复成功才回写（与导出侧 recordBackupTimestamps 口径一致：含会话才算全量备份）。
    // 取本地已有值与备份包 createdAt 的较大值：本机可能已有更近的备份记录，不能被旧备份包改回去。
    if (results.some(r => r.id === 'conversations')) {
        try {
            let ts = Date.parse(manifest.createdAt);
            if (Number.isFinite(ts)) {
                // 防未来时间：打包机器时钟不准时不能把时间写到未来
                ts = Math.min(ts, Date.now());
                const existing = Number(localStorage.getItem(BACKUP_TIME_KEYS.FULL)) || 0;
                if (ts > existing) localStorage.setItem(BACKUP_TIME_KEYS.FULL, String(ts));
            }
        } catch (_) {}
    }
    return { results, errors };
}
