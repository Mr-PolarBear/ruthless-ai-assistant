/**
 * @file svg-preview-helper.js
 * @description 代码预览侧边栏 SVG 独立预览辅助模块。
 * 提供 SVG 代码识别、XSS 安全净化、沙箱隔离渲染、缩放控制、浅/深/棋盘格底色切换与高清 PNG 导出功能。
 */

import { regexPatterns } from './regex.js?v=temp';
import { showNotification } from './ui-updater.js?v=temp';

// 缩放档位配置（25% ~ 400%）
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4.0;
const ZOOM_STEP = 0.25;

// 默认基准画布尺寸（当 SVG 未声明 width/height/viewBox 时兜底）
const DEFAULT_BASE_WIDTH = 400;
const DEFAULT_BASE_HEIGHT = 300;
const MAX_EXPORT_EDGE = 4096;

// Lucide/Feather 风格标准图标集合（统一 viewBox="0 0 24 24" stroke="currentColor"）
const ICONS = {
    zoomOut: `<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="8" y1="11" x2="14" y2="11"/></svg>`,
    zoomIn: `<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/></svg>`,
    fit: `<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>`,
    bgChecker: `<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 12h18M12 3v18"/></svg>`,
    bgLight: `<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>`,
    bgDark: `<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`,
    downloadPng: `<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`
};

/**
 * 判断代码块是否为 SVG（兼容 svg、xml 或未标注语言但内容以 <svg 开头的代码块）
 * @param {HTMLElement|null} codeElement - <code> 元素
 * @param {HTMLElement|null} langTagElement - .code-lang-tag 元素
 * @param {string} [rawText] - 可选原始文本
 * @returns {boolean}
 */
export function isSvgCodeBlock(codeElement, langTagElement, rawText) {
    if (!codeElement) return false;

    let lang = '';
    const classMatch = codeElement.className && codeElement.className.match(regexPatterns.languageMatch);
    if (classMatch && classMatch[1]) {
        lang = classMatch[1].toLowerCase();
    } else if (langTagElement && langTagElement.textContent) {
        lang = langTagElement.textContent.trim().toLowerCase();
    }

    if (lang === 'svg') {
        return true;
    }

    // 兼容 xml、html、htm、纯文本或未标语言：检查正文是否以 <svg 开头（允许前导 XML 声明或注释）
    const compatibleLangs = new Set(['', 'xml', 'html', 'htm', 'txt', 'text', 'plaintext']);
    if (!compatibleLangs.has(lang)) {
        return false;
    }

    const text = typeof rawText === 'string' ? rawText : (codeElement.textContent || '');
    return regexPatterns.svgLeadingTag.test(text);
}

/**
 * 从文本中按标签深度平衡提取首个完整的 <svg>...</svg>（兼容自闭合及嵌套 <svg>，避免兄弟 <svg> 贪婪越界）
 * @param {string} rawText - 原始文本
 * @returns {string|null}
 */
function extractFirstCompleteSvg(rawText) {
    regexPatterns.svgTagToken.lastIndex = 0;
    let startIdx = -1;
    let depth = 0;
    let tokenMatch;

    while ((tokenMatch = regexPatterns.svgTagToken.exec(rawText)) !== null) {
        const tag = tokenMatch[0];
        const isClosing = tag.startsWith('</');
        const isSelfClosing = !isClosing && regexPatterns.svgTrailingSlash.test(tag.slice(0, -1));

        if (!isClosing) {
            if (depth === 0) startIdx = tokenMatch.index;
            if (isSelfClosing) {
                if (depth === 0) {
                    return rawText.slice(startIdx, tokenMatch.index + tag.length);
                }
            } else {
                depth++;
            }
        } else if (depth > 0) {
            depth--;
            if (depth === 0 && startIdx !== -1) {
                return rawText.slice(startIdx, tokenMatch.index + tag.length);
            }
        }
    }
    return null;
}

/**
 * 净化并规范化 SVG 字符串（防 XSS、补齐 xmlns 与 viewBox、解析基准尺寸）
 * @param {string} rawText - 原始代码块文本
 * @returns {{ complete: boolean, svg: string, width: number, height: number, error: string|null }}
 */
export function prepareSvgForPreview(rawText) {
    if (!rawText || typeof rawText !== 'string') {
        return { complete: false, svg: '', width: DEFAULT_BASE_WIDTH, height: DEFAULT_BASE_HEIGHT, error: null };
    }

    const extracted = extractFirstCompleteSvg(rawText);
    if (!extracted) {
        return { complete: false, svg: '', width: DEFAULT_BASE_WIDTH, height: DEFAULT_BASE_HEIGHT, error: null };
    }

    let svgText = extracted;

    // — 为什么这么写 —
    // 1. 主路径优先使用项目内置 DOMPurify 的 SVG Profile，剥离 <script>、<foreignObject> 与内联事件属性
    // 2. 即使后续放入 <iframe sandbox="">，先做 DOMPurify 净化也可防止导出 PNG 时在 Blob 中触发风险
    if (typeof window !== 'undefined' && window.DOMPurify && typeof window.DOMPurify.sanitize === 'function') {
        svgText = window.DOMPurify.sanitize(svgText, {
            USE_PROFILES: { svg: true, svgFilters: true },
            ADD_TAGS: ['use'],
            FORBID_TAGS: ['script', 'foreignObject'],
            FORBID_ATTR: [
                'onload', 'onerror', 'onclick', 'onmouseover', 'onmouseenter',
                'onmouseleave', 'onfocus', 'onblur', 'onanimationstart', 'onanimationend'
            ]
        });
    } else {
        // 兜底正则清洗：当 DOMPurify 未就绪时剥离高危标签与事件
        svgText = svgText
            .replace(regexPatterns.svgUnsafeTag, '')
            .replace(regexPatterns.svgInlineEventAttr, '')
            .replace(regexPatterns.svgJavascriptHref, '');
    }

    if (!svgText || !regexPatterns.svgRootOpenTag.test(svgText)) {
        return { complete: true, svg: '', width: DEFAULT_BASE_WIDTH, height: DEFAULT_BASE_HEIGHT, error: 'SVG 内容无效或已被安全策略拦截' };
    }

    // 解析宽高与 viewBox，按需补齐 xmlns 与 viewBox
    let width = 0;
    let height = 0;

    svgText = svgText.replace(regexPatterns.svgRootOpenTag, (fullTag, attrs = '') => {
        const isSelfClosing = regexPatterns.svgTrailingSlash.test(attrs);
        let updatedAttrs = isSelfClosing ? attrs.replace(regexPatterns.svgTrailingSlash, '') : attrs;

        if (!regexPatterns.svgXmlnsAttr.test(updatedAttrs)) {
            updatedAttrs += ' xmlns="http://www.w3.org/2000/svg"';
        }

        const wMatch = updatedAttrs.match(regexPatterns.svgWidthAttr);
        const hMatch = updatedAttrs.match(regexPatterns.svgHeightAttr);
        if (wMatch) width = parseFloat(wMatch[1]) || 0;
        if (hMatch) height = parseFloat(hMatch[1]) || 0;

        const vbMatch = updatedAttrs.match(regexPatterns.svgViewBoxAttr);
        if (vbMatch && vbMatch[1]) {
            const parts = vbMatch[1].trim().split(regexPatterns.svgViewBoxSplit).map(Number);
            if (parts.length === 4 && parts.every(n => Number.isFinite(n))) {
                if (!width && parts[2] > 0) width = parts[2];
                if (!height && parts[3] > 0) height = parts[3];
            }
        } else if (width > 0 && height > 0) {
            // 若声明了明确宽高但缺少 viewBox，自动补齐以支持等比缩放
            updatedAttrs += ` viewBox="0 0 ${width} ${height}"`;
        }

        return isSelfClosing ? `<svg${updatedAttrs}/>` : `<svg${updatedAttrs}>`;
    });

    const finalWidth = width > 0 ? width : DEFAULT_BASE_WIDTH;
    const finalHeight = height > 0 ? height : DEFAULT_BASE_HEIGHT;

    return {
        complete: true,
        svg: svgText,
        width: finalWidth,
        height: finalHeight,
        error: null
    };
}

/**
 * 构造放入 <iframe sandbox=""> 的零脚本隔离 HTML 文档（SVG 铺满容器，外层缩放不闪烁）
 * @param {string} cleanSvg - 净化后的 SVG 字符串
 * @returns {string}
 */
function buildSandboxedSvgSrcdoc(cleanSvg) {
    return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    background: transparent;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
  }
  svg {
    display: block;
    width: 100% !important;
    height: 100% !important;
    max-width: none !important;
    max-height: none !important;
  }
</style>
</head>
<body>${cleanSvg}</body>
</html>`;
}

/**
 * 将净化后的 SVG 渲染到高清 Canvas 并导出为 PNG 下载
 * @param {string} cleanSvg - 净化后的 SVG 字符串
 * @param {number} baseWidth - 基准宽度
 * @param {number} baseHeight - 基准高度
 */
function exportSvgToPng(cleanSvg, baseWidth, baseHeight) {
    if (!cleanSvg) {
        showNotification('暂无可导出的 SVG 内容', 'warning');
        return;
    }

    // 默认按 2x 导出高清图，同时限制最大边长防止超大图形 OOM
    let scale = 2;
    const maxDim = Math.max(baseWidth, baseHeight);
    if (maxDim * scale > MAX_EXPORT_EDGE) {
        scale = Math.max(1, MAX_EXPORT_EDGE / maxDim);
    }

    const targetW = Math.max(1, Math.round(baseWidth * scale));
    const targetH = Math.max(1, Math.round(baseHeight * scale));

    // 确保导出用的 SVG 根标签带有明确像素尺寸，彻底剥离旧 width/height（含 %/em/pt）并保留自闭合斜杠
    const svgForBlob = cleanSvg.replace(regexPatterns.svgRootOpenTag, (fullTag, attrs = '') => {
        const isSelfClosing = regexPatterns.svgTrailingSlash.test(attrs);
        const bodyAttrs = isSelfClosing ? attrs.replace(regexPatterns.svgTrailingSlash, '') : attrs;
        const cleaned = bodyAttrs
            .replace(regexPatterns.svgAnyWidthAttr, '')
            .replace(regexPatterns.svgAnyHeightAttr, '');
        return isSelfClosing
            ? `<svg${cleaned} width="${targetW}" height="${targetH}"/>`
            : `<svg${cleaned} width="${targetW}" height="${targetH}">`;
    });

    const blob = new Blob([svgForBlob], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const img = new Image();

    img.onload = () => {
        try {
            const canvas = document.createElement('canvas');
            canvas.width = targetW;
            canvas.height = targetH;
            const ctx = canvas.getContext('2d');
            if (!ctx) {
                throw new Error('无法创建 Canvas 2D 上下文');
            }
            ctx.drawImage(img, 0, 0, targetW, targetH);

            canvas.toBlob((pngBlob) => {
                if (!pngBlob) {
                    showNotification('PNG 生成失败，请检查 SVG 格式', 'error');
                    return;
                }
                const pngUrl = URL.createObjectURL(pngBlob);
                const timestamp = new Date().toISOString().replace(regexPatterns.exportTimestampSanitize, '-').slice(0, 19);
                const link = document.createElement('a');
                link.href = pngUrl;
                link.download = `svg_preview_${timestamp}.png`;
                document.body.appendChild(link);
                link.click();
                document.body.removeChild(link);
                setTimeout(() => URL.revokeObjectURL(pngUrl), 1000);
                showNotification('PNG 图片已导出', 'success');
            }, 'image/png');
        } catch (err) {
            console.error('[SvgPreviewHelper] PNG export error:', err);
            showNotification('导出 PNG 失败：SVG 可能包含受限外部资源', 'error');
        } finally {
            URL.revokeObjectURL(url);
        }
    };

    img.onerror = () => {
        URL.revokeObjectURL(url);
        showNotification('SVG 解析失败，无法导出 PNG', 'error');
    };

    img.src = url;
}

/**
 * 为侧边栏克隆代码块挂载 SVG 预览控制器
 * @param {HTMLElement} clone - 侧边栏中的克隆容器
 * @param {HTMLElement} codeElement - 克隆容器内的 <code> 元素
 * @returns {{ onContentUpdate: Function, destroy: Function }}
 */
export function attachSvgPreview(clone, codeElement) {
    let mounted = false;
    let isPreviewMode = false;
    let zoom = 1.0;
    let bgMode = 'checker'; // 'checker' | 'light' | 'dark'
    let latestPrepared = null;
    let debounceTimer = null;

    // 视图与工具栏 DOM 引用
    let toggleBtn = null;
    let previewView = null;
    let stageEl = null;
    let frameWrapEl = null;
    let sandboxIframe = null;
    let placeholderEl = null;
    let zoomLabelEl = null;
    let bgButtons = [];

    const updateBgButtonsState = () => {
        bgButtons.forEach(btn => {
            btn.classList.toggle('active', btn.dataset.bg === bgMode);
        });
        if (stageEl) {
            stageEl.dataset.bg = bgMode;
        }
    };

    const applyZoomAndRender = (forceResetSrcdoc = false) => {
        if (zoomLabelEl) {
            zoomLabelEl.textContent = `${Math.round(zoom * 100)}%`;
        }
        if (!latestPrepared || !latestPrepared.complete || latestPrepared.error || !latestPrepared.svg) {
            return;
        }

        const renderW = Math.max(24, Math.round(latestPrepared.width * zoom));
        const renderH = Math.max(24, Math.round(latestPrepared.height * zoom));

        if (frameWrapEl) {
            frameWrapEl.style.width = `${renderW}px`;
            frameWrapEl.style.height = `${renderH}px`;
        }
        if (sandboxIframe) {
            sandboxIframe.style.width = `${renderW}px`;
            sandboxIframe.style.height = `${renderH}px`;
            if (forceResetSrcdoc || !sandboxIframe.dataset.hasContent) {
                sandboxIframe.srcdoc = buildSandboxedSvgSrcdoc(latestPrepared.svg);
                sandboxIframe.dataset.hasContent = '1';
            }
        }
    };

    const renderSvgContent = () => {
        if (!mounted || !previewView) return;

        const rawText = codeElement.textContent || '';
        const prepared = prepareSvgForPreview(rawText);
        latestPrepared = prepared;

        if (!prepared.complete) {
            if (placeholderEl) {
                placeholderEl.textContent = '接收 SVG 数据中，等待闭合标签 </svg>...';
                placeholderEl.style.display = 'flex';
            }
            if (frameWrapEl) frameWrapEl.style.display = 'none';
            return;
        }

        if (prepared.error || !prepared.svg) {
            if (placeholderEl) {
                placeholderEl.textContent = prepared.error || '未能解析有效 SVG 内容';
                placeholderEl.style.display = 'flex';
            }
            if (frameWrapEl) frameWrapEl.style.display = 'none';
            return;
        }

        if (placeholderEl) placeholderEl.style.display = 'none';
        if (frameWrapEl) frameWrapEl.style.display = 'flex';
        applyZoomAndRender(true);
    };

    const fitToStage = () => {
        if (!stageEl || !latestPrepared || !latestPrepared.complete || !latestPrepared.svg) {
            zoom = 1.0;
            applyZoomAndRender(false);
            return;
        }
        const availW = Math.max(120, stageEl.clientWidth - 48);
        const availH = Math.max(120, stageEl.clientHeight - 48);
        const fitScale = Math.min(availW / latestPrepared.width, availH / latestPrepared.height, 2.0);
        // 对齐到 5% 步长并限制在合法范围
        zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(fitScale * 20) / 20));
        applyZoomAndRender(false);
    };

    const mountIfNeeded = () => {
        if (mounted) return true;

        const langTag = clone.querySelector('.code-lang-tag');
        if (!isSvgCodeBlock(codeElement, langTag)) {
            return false;
        }

        const actionsContainer = clone.querySelector('.code-block-actions');
        const preElement = clone.querySelector('pre');
        if (!actionsContainer || !preElement) {
            return false;
        }

        mounted = true;

        // 1. 在头部操作区创建「预览 SVG / 显示代码」按钮
        toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.textContent = '预览 SVG';
        toggleBtn.className = 'preview-html-btn svg-preview-toggle-btn';
        toggleBtn.style.marginLeft = '8px';

        // 2. 创建 SVG 预览容器（固定工具栏 + 可滚动画布区）
        previewView = document.createElement('div');
        previewView.className = 'svg-preview-view';
        previewView.style.display = 'none';

        const toolbar = document.createElement('div');
        toolbar.className = 'svg-preview-toolbar';
        toolbar.innerHTML = `
            <div class="svg-toolbar-group" aria-label="缩放控制">
                <button type="button" class="svg-tool-btn" data-svg-action="zoom-out" title="缩小">${ICONS.zoomOut}</button>
                <button type="button" class="svg-tool-btn svg-zoom-label" data-svg-action="zoom-reset" title="重置为 100%">100%</button>
                <button type="button" class="svg-tool-btn" data-svg-action="zoom-in" title="放大">${ICONS.zoomIn}</button>
                <button type="button" class="svg-tool-btn" data-svg-action="zoom-fit" title="适应窗口">${ICONS.fit}</button>
            </div>
            <div class="svg-toolbar-group" aria-label="画布底色">
                <button type="button" class="svg-tool-btn active" data-svg-action="bg" data-bg="checker" title="透明棋盘格">${ICONS.bgChecker}</button>
                <button type="button" class="svg-tool-btn" data-svg-action="bg" data-bg="light" title="浅色底">${ICONS.bgLight}</button>
                <button type="button" class="svg-tool-btn" data-svg-action="bg" data-bg="dark" title="深色底">${ICONS.bgDark}</button>
            </div>
            <div class="svg-toolbar-group">
                <button type="button" class="svg-tool-btn svg-export-btn" data-svg-action="export-png" title="导出高清 PNG">
                    ${ICONS.downloadPng}
                    <span>导出 PNG</span>
                </button>
            </div>
        `;

        stageEl = document.createElement('div');
        stageEl.className = 'svg-canvas-stage';
        stageEl.dataset.bg = bgMode;

        placeholderEl = document.createElement('div');
        placeholderEl.className = 'svg-preview-placeholder';
        placeholderEl.textContent = '正在准备 SVG 预览...';

        frameWrapEl = document.createElement('div');
        frameWrapEl.className = 'svg-frame-wrap';
        frameWrapEl.style.display = 'none';

        // 使用最高隔离级别 sandbox="" 彻底禁用脚本与同源访问
        sandboxIframe = document.createElement('iframe');
        sandboxIframe.className = 'svg-sandbox-frame';
        sandboxIframe.setAttribute('sandbox', '');
        sandboxIframe.setAttribute('title', 'SVG 安全预览画布');
        sandboxIframe.setAttribute('frameborder', '0');

        frameWrapEl.appendChild(sandboxIframe);
        stageEl.appendChild(placeholderEl);
        stageEl.appendChild(frameWrapEl);

        previewView.appendChild(toolbar);
        previewView.appendChild(stageEl);

        preElement.parentNode.insertBefore(previewView, preElement.nextSibling);
        actionsContainer.appendChild(toggleBtn);

        zoomLabelEl = toolbar.querySelector('.svg-zoom-label');
        bgButtons = Array.from(toolbar.querySelectorAll('[data-svg-action="bg"]'));
        updateBgButtonsState();

        // 工具栏事件委托
        toolbar.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-svg-action]');
            if (!btn) return;
            const action = btn.dataset.svgAction;

            if (action === 'zoom-out') {
                zoom = Math.max(MIN_ZOOM, Math.round((zoom - ZOOM_STEP) * 100) / 100);
                applyZoomAndRender(false);
            } else if (action === 'zoom-in') {
                zoom = Math.min(MAX_ZOOM, Math.round((zoom + ZOOM_STEP) * 100) / 100);
                applyZoomAndRender(false);
            } else if (action === 'zoom-reset') {
                zoom = 1.0;
                applyZoomAndRender(false);
            } else if (action === 'zoom-fit') {
                fitToStage();
            } else if (action === 'bg') {
                bgMode = btn.dataset.bg || 'checker';
                updateBgButtonsState();
            } else if (action === 'export-png') {
                if (latestPrepared && latestPrepared.complete && latestPrepared.svg) {
                    exportSvgToPng(latestPrepared.svg, latestPrepared.width, latestPrepared.height);
                } else {
                    showNotification('请等待 SVG 内容接收完整后再导出', 'warning');
                }
            }
        });

        // 支持 Ctrl + 滚轮缩放画布
        stageEl.addEventListener('wheel', (e) => {
            if (!e.ctrlKey) return;
            e.preventDefault();
            const delta = e.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP;
            const nextZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round((zoom + delta) * 100) / 100));
            if (nextZoom !== zoom) {
                zoom = nextZoom;
                applyZoomAndRender(false);
            }
        }, { passive: false });

        // 切换「预览 SVG / 显示代码」
        const switchToPreview = () => {
            isPreviewMode = true;
            previewView.style.display = 'flex';
            preElement.style.display = 'none';
            toggleBtn.textContent = '显示代码';
            toggleBtn.classList.add('active');
            renderSvgContent();
            // 首次打开且图形较大时自动适应窗口
            requestAnimationFrame(() => {
                if (!mounted || !isPreviewMode) return;
                if (latestPrepared && latestPrepared.complete && stageEl) {
                    const availW = stageEl.clientWidth - 48;
                    const availH = stageEl.clientHeight - 48;
                    if (availW > 0 && availH > 0 && (latestPrepared.width > availW || latestPrepared.height > availH)) {
                        fitToStage();
                    }
                }
            });
        };

        const switchToCode = () => {
            isPreviewMode = false;
            previewView.style.display = 'none';
            preElement.style.display = 'block';
            toggleBtn.textContent = '预览 SVG';
            toggleBtn.classList.remove('active');
        };

        toggleBtn.addEventListener('click', () => {
            if (isPreviewMode) {
                switchToCode();
            } else {
                switchToPreview();
            }
        });

        return true;
    };

    // 尝试在打开侧边栏时立即挂载（若此时已有 SVG 特征）
    mountIfNeeded();

    return {
        /**
         * 供 CodePreviewManager.setupLiveSync 在代码内容变化时调用
         */
        onContentUpdate() {
            // 流式初期可能未带 svg 标记，内容流到 <svg 时再补挂按钮
            if (!mounted) {
                mountIfNeeded();
            }
            if (!mounted || !isPreviewMode) return;

            if (debounceTimer) clearTimeout(debounceTimer);
            debounceTimer = setTimeout(() => {
                debounceTimer = null;
                renderSvgContent();
            }, 180);
        },

        /**
         * 清理定时器与 DOM 引用
         */
        destroy() {
            if (debounceTimer) {
                clearTimeout(debounceTimer);
                debounceTimer = null;
            }
            mounted = false;
            isPreviewMode = false;
            latestPrepared = null;
            toggleBtn = null;
            previewView = null;
            stageEl = null;
            frameWrapEl = null;
            sandboxIframe = null;
            placeholderEl = null;
            zoomLabelEl = null;
            bgButtons = [];
        }
    };
}
