import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/common';
import MarkdownIt from 'markdown-it';

const ALLOWED_TAGS = [
  'p',
  'br',
  'strong',
  'em',
  'del',
  'code',
  'pre',
  'blockquote',
  'ul',
  'ol',
  'li',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'a',
  'hr',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'span',
];

const ALLOWED_ATTR = ['href', 'title', 'class', 'target', 'rel'];

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function highlightCode(code: string, language: string): string {
  if (language !== '' && hljs.getLanguage(language)) {
    try {
      const highlighted = hljs.highlight(code, { language, ignoreIllegals: true }).value;
      const safeLang = language.replace(/[^a-zA-Z0-9_+-]/g, '');
      return `<pre class="hljs"><code class="language-${safeLang}">${highlighted}</code></pre>`;
    } catch {
      // 回退到纯文本转义
    }
  }
  return `<pre class="hljs"><code>${escapeHtml(code)}</code></pre>`;
}

const md = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true,
  highlight: highlightCode,
});

let hookRegistered = false;

function ensureSanitizerHook(): void {
  if (hookRegistered) {
    return;
  }
  hookRegistered = true;
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A') {
      const href = node.getAttribute('href') ?? '';
      const trimmed = href.trim();
      const allowedProtocol = /^(https?:|mailto:)/i.test(trimmed);
      if (!allowedProtocol) {
        node.removeAttribute('href');
        node.removeAttribute('target');
        node.removeAttribute('rel');
        return;
      }
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    }
  });
}

/** 将 Markdown 渲染并经过 DOMPurify 白名单清洗，可安全注入页面。 */
export function renderMarkdown(source: string): string {
  ensureSanitizerHook();
  const rawHtml = md.render(source);
  return DOMPurify.sanitize(rawHtml, {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    ALLOW_DATA_ATTR: false,
    FORBID_ATTR: ['style'],
    ALLOW_UNKNOWN_PROTOCOLS: false,
  });
}
