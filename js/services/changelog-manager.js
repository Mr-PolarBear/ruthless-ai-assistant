/**
 * @file changelog-manager.js
 * @description 专职负责版本更新日志的单点数据源加载（读取根目录 更新日志.md）、
 * 安全 DOM 渲染、最新版本号感知与本地已读状态持久化管理。
 *
 * — 为什么这么写 —
 * 1. 痛点：此前 modals.html 与 更新日志.md 需要双份手工维护，不仅容易遗漏不同步，
 *    还导致 modals.html 堆积近 700 行静态更新日志 HTML；
 * 2. 机制：
 *    - 统一以根目录 `更新日志.md` 为唯一数据源（Single Source of Truth）；
 *    - 通过 fetch(encodeURI('./更新日志.md') + '?v=...') 动态拉取并按 Markdown 标题结构解析为版本卡片；
 *    - 所有文本与行内格式均使用安全 DOM API（createElement / textContent）构建，零 innerHTML 注入风险；
 *    - 首屏启动时拉取并提取最新版本号（如 "v3.6.11"）比对 localStorage，有新版本则主动弹窗展示。
 */

import { regexPatterns } from '../regex.js?v=temp';

/** 本地存储 Key：记录用户上次查看过的更新日志版本号 */
export const CHANGELOG_STORAGE_KEY = 'ai-chat-last-changelog-version';

/** 默认直接展开展示的最近版本数量，更早的历史版本折叠并按需懒加载 DOM */
const RECENT_VISIBLE_VERSIONS = 5;

/** 内存缓存：避免同会话重复请求与重复解析 更新日志.md */
let cachedVersions = null;
let loadingPromise = null;

/**
 * 获取用于更新日志防缓存的查询版本号
 * @returns {string} 来自 <meta name="app-version"> 的发版号或时间戳
 */
function getChangelogCacheKey() {
    const meta = document.querySelector('meta[name="app-version"]');
    const content = meta ? (meta.getAttribute('content') || '').trim() : '';
    if (content && content !== 'temp') {
        return content;
    }
    return String(Date.now());
}

/**
 * 去除小节标题开头的装饰性 Emoji，保持弹窗排版视觉克制统一
 * @param {string} title - 原始小节标题
 * @returns {string} 清洗后的标题文本
 */
function cleanSectionTitle(title) {
    return (title || '').replace(regexPatterns.changelogLeadingSymbols, '').trim();
}

/**
 * 根据小节标题与条目文案推断左侧圆点类型（feat / fix / opt）
 * @param {string} sectionTitle - 所属小节标题
 * @param {string} itemText - 条目文本
 * @returns {'feat'|'fix'|'opt'} 圆点样式类名
 */
function inferChangelogItemType(sectionTitle, itemText) {
    const combined = `${sectionTitle || ''} ${itemText || ''}`;
    if (combined.includes('修复') || combined.includes('Bug') || combined.includes('缺陷') || combined.includes('防错')) {
        return 'fix';
    }
    if (combined.includes('新增') || combined.includes('新功能') || combined.includes('上线') || combined.includes('重磅')) {
        return 'feat';
    }
    return 'opt';
}

/**
 * 将 更新日志.md 原始文本解析为结构化版本数组
 * @param {string} markdown - Markdown 原文
 * @returns {Array<{ version: string, date: string, sections: Array<{ title: string, items: Array<{ text: string, type: string, subItems: string[] }> }> }>}
 */
export function parseChangelogMarkdown(markdown) {
    if (!markdown || typeof markdown !== 'string') return [];

    const lines = markdown.replace(regexPatterns.crlfGlobal, '\n').split('\n');
    const versions = [];
    let currentVersion = null;
    let currentSection = null;
    let currentItem = null;

    const ensureSection = (title = '') => {
        if (!currentVersion) return null;
        if (!currentSection || (title && currentSection.title !== title)) {
            currentSection = { title, items: [] };
            currentVersion.sections.push(currentSection);
        }
        return currentSection;
    };

    for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed || regexPatterns.changelogDivider.test(trimmed)) {
            continue;
        }

        // 1. 版本标题：## 📅 2026-12-05 (v3.6.11) 或 ## 📅 2026-08-22
        const verMatch = trimmed.match(regexPatterns.changelogVersionHeading);
        if (verMatch) {
            const date = verMatch[1].trim();
            const version = verMatch[2] ? verMatch[2].trim() : date;
            currentVersion = { version, date, sections: [] };
            versions.push(currentVersion);
            currentSection = null;
            currentItem = null;
            continue;
        }

        // 跳过文档顶部 # 标题与简介，直到遇到首个版本块
        if (!currentVersion) continue;

        // 2. 小节标题：### ...
        const secMatch = trimmed.match(regexPatterns.changelogSectionHeading);
        if (secMatch) {
            const cleanTitle = cleanSectionTitle(secMatch[1]);
            currentSection = { title: cleanTitle, items: [] };
            currentVersion.sections.push(currentSection);
            currentItem = null;
            continue;
        }

        // 3. 缩进子条目（必须先于主条目判定，保留多级层次）
        const subMatch = rawLine.match(regexPatterns.changelogSubItem);
        if (subMatch && currentItem) {
            currentItem.subItems.push(subMatch[1].trim());
            continue;
        }

        // 4. 主条目：1. ... 或 - ...
        const mainMatch = trimmed.match(regexPatterns.changelogMainItem);
        if (mainMatch) {
            const sec = ensureSection('');
            const itemText = mainMatch[1].trim();
            currentItem = {
                text: itemText,
                type: inferChangelogItemType(sec ? sec.title : '', itemText),
                subItems: []
            };
            sec.items.push(currentItem);
            continue;
        }

        // 5. 普通续行文本：附加到上一条或作为独立条目展示
        if (currentItem) {
            if (currentItem.subItems.length > 0) {
                currentItem.subItems[currentItem.subItems.length - 1] += ` ${trimmed}`;
            } else {
                currentItem.text += ` ${trimmed}`;
            }
        } else {
            const sec = ensureSection('');
            currentItem = {
                text: trimmed,
                type: inferChangelogItemType(sec ? sec.title : '', trimmed),
                subItems: []
            };
            sec.items.push(currentItem);
        }
    }

    return versions;
}

/**
 * 将包含 **加粗** 与 `行内代码` 的纯文本安全追加到目标容器（纯 DOM 构建，杜绝 XSS）
 * @param {HTMLElement} container - 目标 DOM 容器
 * @param {string} text - 原始条目文本
 */
function appendFormattedInlineText(container, text) {
    if (!text) return;
    const parts = text.split(regexPatterns.changelogInlineToken);
    parts.forEach(part => {
        if (!part) return;
        if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
            const strong = document.createElement('strong');
            strong.textContent = part.slice(2, -2);
            container.appendChild(strong);
        } else if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
            const code = document.createElement('code');
            code.className = 'changelog-inline-code';
            code.textContent = part.slice(1, -1);
            container.appendChild(code);
        } else {
            container.appendChild(document.createTextNode(part));
        }
    });
}

/**
 * 创建单个版本块的 DOM 节点
 * @param {object} ver - 单个版本对象
 * @returns {HTMLDivElement}
 */
function buildVersionElement(ver) {
    const versionEl = document.createElement('div');
    versionEl.className = 'changelog-version';

    const headerEl = document.createElement('div');
    headerEl.className = 'changelog-version-header';

    const tagEl = document.createElement('span');
    tagEl.className = 'changelog-version-tag';
    tagEl.textContent = ver.version;

    const dateEl = document.createElement('span');
    dateEl.className = 'changelog-version-date';
    dateEl.textContent = ver.date;

    headerEl.appendChild(tagEl);
    if (ver.date && ver.date !== ver.version) {
        headerEl.appendChild(dateEl);
    }
    versionEl.appendChild(headerEl);

    ver.sections.forEach(sec => {
        if (sec.title) {
            const secTitleEl = document.createElement('div');
            secTitleEl.className = 'changelog-section-title';
            secTitleEl.textContent = sec.title;
            versionEl.appendChild(secTitleEl);
        }

        if (sec.items.length > 0) {
            const ul = document.createElement('ul');
            ul.className = 'changelog-list';

            sec.items.forEach(item => {
                const li = document.createElement('li');
                li.className = `changelog-item ${item.type || 'opt'}`;
                appendFormattedInlineText(li, item.text);

                if (item.subItems && item.subItems.length > 0) {
                    const subUl = document.createElement('ul');
                    subUl.className = 'changelog-sublist';
                    item.subItems.forEach(subText => {
                        const subLi = document.createElement('li');
                        appendFormattedInlineText(subLi, subText);
                        subUl.appendChild(subLi);
                    });
                    li.appendChild(subUl);
                }

                ul.appendChild(li);
            });

            versionEl.appendChild(ul);
        }
    });

    return versionEl;
}

/**
 * 构建 Lucide 风格的折叠箭头 SVG 图标
 * @returns {SVGSVGElement}
 */
function createChevronDownSvg() {
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('width', '15');
    svg.setAttribute('height', '15');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.classList.add('changelog-older-chevron');
    const polyline = document.createElementNS(svgNS, 'polyline');
    polyline.setAttribute('points', '6 9 12 15 18 9');
    svg.appendChild(polyline);
    return svg;
}

/**
 * 将结构化版本数组渲染到更新日志弹窗容器中
 * — 为什么这么写 —
 * 默认仅渲染最近 RECENT_VISIBLE_VERSIONS 个版本，其余更早的历史版本完全不创建 DOM 节点，
 * 仅在用户主动点击“展开更早历史版本”后才按需构建挂载，兼顾首屏弹窗轻快与查阅完整历史的需求。
 * @param {Array} versions - parseChangelogMarkdown 返回的版本列表
 */
function renderChangelogToModal(versions) {
    const container = document.getElementById('changelog-content');
    if (!container) return;

    container.textContent = '';

    if (!Array.isArray(versions) || versions.length === 0) {
        const emptyBox = document.createElement('div');
        emptyBox.className = 'changelog-status-box';
        emptyBox.textContent = '暂无更新日志记录。';
        container.appendChild(emptyBox);
        return;
    }

    const fragment = document.createDocumentFragment();
    const recentVersions = versions.slice(0, RECENT_VISIBLE_VERSIONS);
    const olderVersions = versions.slice(RECENT_VISIBLE_VERSIONS);

    recentVersions.forEach(ver => {
        fragment.appendChild(buildVersionElement(ver));
    });

    if (olderVersions.length > 0) {
        const olderWrapper = document.createElement('div');
        olderWrapper.className = 'changelog-older-wrapper';

        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'changelog-older-toggle-btn';
        toggleBtn.setAttribute('aria-expanded', 'false');

        const labelSpan = document.createElement('span');
        labelSpan.textContent = `展开更早历史版本（共 ${olderVersions.length} 个）`;
        toggleBtn.appendChild(createChevronDownSvg());
        toggleBtn.appendChild(labelSpan);

        const olderListContainer = document.createElement('div');
        olderListContainer.className = 'changelog-older-list';
        olderListContainer.hidden = true;

        let isExpanded = false;
        toggleBtn.addEventListener('click', () => {
            isExpanded = !isExpanded;
            toggleBtn.setAttribute('aria-expanded', String(isExpanded));
            toggleBtn.classList.toggle('expanded', isExpanded);

            if (isExpanded) {
                // 首次或重新展开时才构建历史版本 DOM，未点击时不占用任何节点
                if (!olderListContainer.hasChildNodes()) {
                    const olderFrag = document.createDocumentFragment();
                    olderVersions.forEach(ver => {
                        olderFrag.appendChild(buildVersionElement(ver));
                    });
                    olderListContainer.appendChild(olderFrag);
                }
                olderListContainer.hidden = false;
                labelSpan.textContent = `收起更早历史版本（共 ${olderVersions.length} 个）`;
            } else {
                olderListContainer.hidden = true;
                olderListContainer.textContent = '';
                labelSpan.textContent = `展开更早历史版本（共 ${olderVersions.length} 个）`;
            }
        });

        olderWrapper.appendChild(toggleBtn);
        olderWrapper.appendChild(olderListContainer);
        fragment.appendChild(olderWrapper);
    }

    container.appendChild(fragment);
}

/**
 * 渲染加载失败的降级提示与重试按钮
 * @param {string} reason - 简要错误说明
 */
function renderChangelogError(reason) {
    const container = document.getElementById('changelog-content');
    if (!container) return;

    container.textContent = '';

    const box = document.createElement('div');
    box.className = 'changelog-status-box';

    const msg = document.createElement('div');
    msg.textContent = reason || '更新日志加载失败，请确认 更新日志.md 文件可访问后重试。';

    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'changelog-retry-btn';
    retryBtn.textContent = '重新加载';
    retryBtn.addEventListener('click', () => {
        ensureChangelogRendered(true);
    });

    box.appendChild(msg);
    box.appendChild(retryBtn);
    container.appendChild(box);
}

/**
 * 从根目录 更新日志.md 异步拉取并解析更新日志（带内存缓存与并发去重）
 * @param {boolean} [forceReload=false] - 是否忽略缓存强制重新拉取
 * @returns {Promise<Array>} 解析后的版本数组
 */
export async function loadChangelogData(forceReload = false) {
    if (!forceReload && Array.isArray(cachedVersions)) {
        return cachedVersions;
    }
    if (!forceReload && loadingPromise) {
        return loadingPromise;
    }

    const url = `${encodeURI('./更新日志.md')}?v=${encodeURIComponent(getChangelogCacheKey())}`;

    loadingPromise = fetch(url, { cache: 'no-cache' })
        .then(res => {
            if (!res.ok) {
                throw new Error(`HTTP ${res.status}`);
            }
            return res.text();
        })
        .then(mdText => {
            const parsed = parseChangelogMarkdown(mdText);
            cachedVersions = parsed;
            return parsed;
        })
        .finally(() => {
            loadingPromise = null;
        });

    return loadingPromise;
}

/**
 * 确保弹窗中的更新日志已完成拉取与 DOM 渲染
 * @param {boolean} [forceReload=false] - 是否强制重新拉取
 * @returns {Promise<Array|null>}
 */
async function ensureChangelogRendered(forceReload = false) {
    const container = document.getElementById('changelog-content');
    if (container && (forceReload || !cachedVersions)) {
        container.textContent = '';
        const loadingBox = document.createElement('div');
        loadingBox.className = 'changelog-status-box';
        loadingBox.textContent = '正在加载更新日志...';
        container.appendChild(loadingBox);
    }

    try {
        const versions = await loadChangelogData(forceReload);
        renderChangelogToModal(versions);
        return versions;
    } catch (err) {
        console.error('[ChangelogManager] 加载 更新日志.md 失败:', err);
        renderChangelogError('更新日志加载失败（无法读取 更新日志.md），请点击重试。');
        return null;
    }
}

/**
 * 动态提取更新日志中排在最前方的最新版本号
 * @returns {string|null} 最新版本号字符串（如 "v3.6.11"），若尚未加载则返回 null
 */
export function getLatestChangelogVersion() {
    if (Array.isArray(cachedVersions) && cachedVersions.length > 0) {
        return cachedVersions[0].version || null;
    }

    const modal = document.getElementById('changelog-modal');
    if (!modal) return null;

    const firstTag = modal.querySelector('.changelog-version-tag');
    if (firstTag && firstTag.textContent) {
        return firstTag.textContent.trim();
    }

    return null;
}

/**
 * 打开更新日志弹窗并规范重置视图状态
 */
export function openChangelogModal() {
    const modal = document.getElementById('changelog-modal');
    if (!modal) return;

    modal.style.display = 'flex';

    // — 为什么这么写 —
    // 主动唤起时，强制激活“更新日志”标签页并滚动置顶，确保用户第一眼看到的是最新版本的更新条目，
    // 避免因上次关闭前停留在“待开发功能”标签页而展示错位。
    const tabBtns = modal.querySelectorAll('.changelog-tab-btn');
    const tabContents = modal.querySelectorAll('.changelog-tab-content');

    tabBtns.forEach(btn => {
        if (btn.getAttribute('data-changelog-tab') === 'changelog-content') {
            btn.classList.add('active');
        } else {
            btn.classList.remove('active');
        }
    });

    tabContents.forEach(content => {
        if (content.id === 'changelog-content') {
            content.classList.add('active');
        } else {
            content.classList.remove('active');
        }
    });

    const modalBody = modal.querySelector('.modal-body');
    if (modalBody) {
        modalBody.scrollTop = 0;
    }

    // 若尚未加载完成，触发异步加载与渲染
    if (!Array.isArray(cachedVersions)) {
        ensureChangelogRendered(false);
    } else {
        // 确保 DOM 已存在渲染结果
        const container = document.getElementById('changelog-content');
        if (container && !container.querySelector('.changelog-version')) {
            renderChangelogToModal(cachedVersions);
        }
    }
}

/**
 * 关闭更新日志弹窗
 */
export function closeChangelogModal() {
    const modal = document.getElementById('changelog-modal');
    if (modal) {
        modal.style.display = 'none';
    }
}

/**
 * 应用启动时异步读取 更新日志.md 检测最新版本并决定是否主动弹出更新日志
 * @param {number} [delayMs=400] - 延时执行毫秒数，避开首屏繁忙渲染
 */
export function checkAndShowChangelogOnStartup(delayMs = 400) {
    setTimeout(async () => {
        try {
            const versions = await loadChangelogData(false);
            if (!Array.isArray(versions) || versions.length === 0) {
                console.warn('[ChangelogManager] 未能从 更新日志.md 解析出有效版本，跳过主动弹窗');
                return;
            }

            renderChangelogToModal(versions);
            const latestVersion = versions[0].version;
            if (!latestVersion) return;

            const savedVersion = localStorage.getItem(CHANGELOG_STORAGE_KEY);

            // 若本地未记录此版本，或与最新版本不一致，则主动弹窗
            if (savedVersion !== latestVersion) {
                console.log(`[ChangelogManager] 检测到新版本更新日志 (${latestVersion})，本地记录为 (${savedVersion || '无'})，正在主动展示更新日志弹窗...`);
                openChangelogModal();
                // 立即记录当前版本，防止该版本后续再次弹出打扰用户
                localStorage.setItem(CHANGELOG_STORAGE_KEY, latestVersion);
            }
        } catch (err) {
            console.error('[ChangelogManager] 检测更新日志弹窗逻辑异常:', err);
        }
    }, delayMs);
}
