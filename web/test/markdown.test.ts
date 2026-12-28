import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../src/markdown.ts';

describe('renderMarkdown', () => {
  it('渲染基础 Markdown、表格与代码高亮', () => {
    const html = renderMarkdown('**粗体**\n\n```js\nconst answer = 42;\n```');
    expect(html).toContain('<strong>粗体</strong>');
    expect(html).toContain('hljs');
    expect(html).toContain('language-js');
  });

  it('未知语言代码块按纯文本转义', () => {
    const html = renderMarkdown('```unknownlang\n<script>alert(1)</script>\n```');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('XSS 语料全部被清洗', () => {
    const corpus = [
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(1)>',
      '<a href="javascript:alert(1)" style="color:red">x</a>',
      '[bad](javascript:alert(1))',
      '[bad2](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)',
      '[bad3](vbscript:msgbox(1))',
      '![x](javascript:alert(1))',
      '<iframe src="https://evil.example"></iframe>',
      '<svg onload=alert(1)></svg>',
      '[entity](java&#115;cript:alert(1))',
    ];
    for (const input of corpus) {
      const html = renderMarkdown(input);
      expect(html).not.toMatch(/<script/i);
      expect(html).not.toMatch(/<iframe/i);
      expect(html).not.toMatch(/<img/i);
      const container = document.createElement('div');
      container.innerHTML = html;
      expect(container.querySelector('script,iframe,svg,img,object,embed')).toBeNull();
      for (const element of Array.from(container.querySelectorAll('*'))) {
        for (const attribute of Array.from(element.attributes)) {
          const name = attribute.name.toLowerCase();
          expect(name.startsWith('on')).toBe(false);
          expect(name).not.toBe('style');
          if (name === 'href' || name === 'src') {
            expect(attribute.value).not.toMatch(/^(javascript|data|vbscript):/i);
          }
        }
      }
    }
  });

  it('外链仅允许 http/https/mailto 并补全安全属性', () => {
    const html = renderMarkdown('[站点](https://example.com/a) [邮件](mailto:a@example.com)');
    expect(html).toContain('href="https://example.com/a"');
    expect(html).toContain('href="mailto:a@example.com"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    const relative = renderMarkdown('[相对](/secret/path)');
    expect(relative).not.toContain('href="/secret/path"');
  });
});
