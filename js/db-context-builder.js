/**
 * @file db-context-builder.js
 * @description 数据库上下文系统消息组装与示例数据截断公用模块
 *
 * — 为什么这么写 —
 * 1. api-common.js（实际发送给大模型）与 utils.js（上下文 Token 统计）此前各自维护一套拼接逻辑，
 *    新增「附带 3 行示例数据」后若继续双写极易产生统计与实发内容漂移；
 * 2. 抽取统一构造器，同时对示例数据中的超长字段值做 200 字符截断，防止单条 TEXT/JSON 大字段打爆上下文。
 */

import { state } from './state.js?v=temp';

/** 单个字段值的最大保留字符数（超出则截断并标注） */
export const SAMPLE_CELL_MAX_LENGTH = 200;

/** 每个表最多附带的示例数据行数（与后端锁定前 3 条一致） */
export const SAMPLE_MAX_ROWS = 3;

/** 数据库类型对应的方言展示名（帮助模型准确切换 SQL 方言） */
const DB_TYPE_DIALECT_MAP = {
    mysql: 'MySQL',
    gaussdb: 'GaussDB (高斯数据库，PostgreSQL 兼容语法)',
    tdsql: 'TDSQL (MySQL 兼容语法)'
};

/**
 * 生成会话中表样例缓存的隔离键，防止不同数据库下的同名表互相覆盖
 * @param {string} dbId - 数据库连接 ID
 * @param {string} tableName - 表名
 * @returns {string}
 */
export function getTableSampleKey(dbId, tableName) {
    return `${dbId || ''}::${tableName || ''}`;
}

/**
 * 截断单个单元格值，避免大字段（富文本、长 JSON、Base64）消耗过多 Token
 * @param {*} value - 原始单元格值
 * @param {number} [maxLen=SAMPLE_CELL_MAX_LENGTH] - 最大保留长度
 * @returns {*} 截断后的安全值
 */
export function truncateSampleCell(value, maxLen = SAMPLE_CELL_MAX_LENGTH) {
    if (value === null || value === undefined) return value;
    if (typeof value === 'number' || typeof value === 'boolean') return value;

    let text = '';
    if (typeof value === 'string') {
        text = value;
    } else {
        try {
            text = JSON.stringify(value);
        } catch (_) {
            text = String(value);
        }
    }

    if (text.length <= maxLen) {
        return typeof value === 'string' ? text : value;
    }
    return `${text.slice(0, maxLen)}...(已截断)`;
}

/**
 * 对示例数据行数组执行逐单元格截断，并限制最多返回 3 行
 * @param {Array<Object>} rows - 原始行数组
 * @param {number} [maxLen=SAMPLE_CELL_MAX_LENGTH] - 单字段最大长度
 * @returns {Array<Object>}
 */
export function truncateSampleRows(rows, maxLen = SAMPLE_CELL_MAX_LENGTH) {
    if (!Array.isArray(rows) || rows.length === 0) return [];
    return rows.slice(0, SAMPLE_MAX_ROWS).map(row => {
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
            return truncateSampleCell(row, maxLen);
        }
        const safeRow = {};
        Object.keys(row).forEach(key => {
            safeRow[key] = truncateSampleCell(row[key], maxLen);
        });
        return safeRow;
    });
}

/**
 * 从会话缓存中读取指定表的示例数据记录
 * 优先按 dbId::tableName 读取，向下兼容旧的纯 tableName 键
 * @param {Object} conv - 会话对象
 * @param {string} dbId - 数据库连接 ID
 * @param {string} tableName - 表名
 * @returns {{ rows: Array<Object>, fetchedAt?: number } | null}
 */
export function getCachedTableSample(conv, dbId, tableName) {
    if (!conv || !conv.dbTableSamples) return null;
    const scopedKey = getTableSampleKey(dbId, tableName);
    const entry = conv.dbTableSamples[scopedKey] || conv.dbTableSamples[tableName];
    if (!entry) return null;
    if (Array.isArray(entry)) {
        return { rows: entry };
    }
    if (Array.isArray(entry.rows)) {
        return entry;
    }
    return null;
}

/**
 * 根据会话当前选中的数据表、表结构与勾选的示例数据，组装系统提示词文本
 * @param {Object} conv - 当前会话对象
 * @param {Object} [dbConnectionsMap] - 可选的数据库连接字典（默认读取 state.dbConnections）
 * @returns {string} 完整的数据库上下文系统消息；若未选表则返回空字符串
 */
export function buildDbContextSystemPrompt(conv, dbConnectionsMap = state.dbConnections) {
    if (!conv || !conv.dbId || !conv.dbSelections) return '';
    const selectedTables = conv.dbSelections[conv.dbId];
    if (!Array.isArray(selectedTables) || selectedTables.length === 0) return '';

    const sampleSelectedList = (conv.dbSampleSelections && Array.isArray(conv.dbSampleSelections[conv.dbId]))
        ? conv.dbSampleSelections[conv.dbId]
        : [];
    const sampleSelectedSet = new Set(sampleSelectedList);

    // 拼接当前数据库的元信息（连接名、类型/方言、库名、高斯 Schema），防止换库后 SQL 方言错乱
    const currentDb = dbConnectionsMap ? dbConnectionsMap[conv.dbId] : null;
    let dbMetaLine = '';
    if (currentDb) {
        const dialectName = DB_TYPE_DIALECT_MAP[currentDb.type] || currentDb.type || '未知类型';
        const metaParts = [
            currentDb.name ? `连接名：${currentDb.name}` : '',
            `数据库类型：${dialectName}`,
            currentDb.database ? `库名：${currentDb.database}` : '',
            currentDb.type === 'gaussdb' ? `Schema：${(currentDb.schema || '').trim() || 'public'}` : ''
        ].filter(Boolean);
        if (metaParts.length > 0) {
            dbMetaLine = `${metaParts.join(' | ')}\n`;
        }
    }

    let contextContent = `【当前数据库上下文（实时生效，可能随对话切换）】\n${dbMetaLine}当前已选数据表：${selectedTables.join(', ')}\n\n`;

    const tableBlocks = [];
    selectedTables.forEach(name => {
        const structure = conv.dbTableInfos ? conv.dbTableInfos[name] : '';
        const includeSample = sampleSelectedSet.has(name);
        const sampleEntry = includeSample ? getCachedTableSample(conv, conv.dbId, name) : null;

        if (!structure && !includeSample) return;

        const parts = [`表名: ${name}`];
        if (structure) {
            parts.push(`表结构信息:\n${structure}`);
        }
        if (includeSample && sampleEntry) {
            const safeRows = truncateSampleRows(sampleEntry.rows);
            if (safeRows.length > 0) {
                parts.push(`示例数据(前${safeRows.length}行，紧凑JSON):\n${JSON.stringify(safeRows)}`);
            } else {
                parts.push('示例数据: （当前表暂无数据）');
            }
        }
        tableBlocks.push(parts.join('\n'));
    });

    if (tableBlocks.length > 0) {
        contextContent += `【数据表详细结构与示例数据】\n${tableBlocks.join('\n\n')}\n\n`;
    }

    // — 为什么这么写 —
    // 1. 显式声明“动态切换规则”，避免用户在多轮对话中途换库/换表后，模型受历史对话中的旧表干扰产生幻觉；
    // 2. 结合上方注入的数据库类型/Schema 元信息，确保模型严格使用当前库的 SQL 方言。
    contextContent += [
        '指令：',
        '1. 上下文切换规则：本区块展示的是用户当前最新选中的数据库与数据表（用户可能在对话中途随时切换库或表）。如果历史对话中讨论过其他数据库或数据表，而它们已不在本区块的“当前已选数据表”中，说明用户已主动切换上下文——请完全以本区块最新的数据库类型、表结构与示例数据为准，忽略历史对话中与旧库/旧表相关的字段假设和 SQL 结论（除非用户明确要求与旧表对比）。',
        '2. 严谨生成规则：请严格按照当前数据库类型对应的 SQL 方言回答问题或生成 SQL。如果对任何字段的含义、关联关系或数据类型存在歧义，可能影响 SQL 执行结果的准确性，你必须先提出疑问，禁止猜测生成可能错误的 SQL，请等待用户补充信息。'
    ].join('\n');

    return contextContent;
}
