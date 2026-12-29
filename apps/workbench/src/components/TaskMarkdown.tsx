import MarkdownIt from 'markdown-it';
import { createElement, Fragment, type ReactNode } from 'react';

// 任务文字来自用户和 Agent，只接受 Markdown；所有文本由 React 转义，不挂载原始 HTML。
const markdown = new MarkdownIt({ html: false });
type Token = ReturnType<typeof markdown.parse>[number];
const containers = new Set(['p', 'blockquote', 'ul', 'li', 'thead', 'tbody', 'tr', 'strong', 'em', 's']);

type Frame = { token: Token; key: number; children: ReactNode[] };

export function parseTaskMarkdown(text: string) {
  return markdown.parse(text, {});
}

function inlineText(tokens: readonly Token[]): string {
  return tokens.map(token => {
    if (token.type === 'text' || token.type === 'code_inline') return token.content;
    if (token.type === 'softbreak' || token.type === 'hardbreak') return ' ';
    if (token.type === 'image') return inlineText(token.children ?? []);
    return '';
  }).join('');
}

export function taskMarkdownExcerpt(tokens: readonly Token[]) {
  let fallback = '';
  for (const [index, token] of tokens.entries()) {
    if (token.type !== 'inline') continue;
    const text = inlineText(token.children ?? []).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    fallback ||= text;
    // 优先取第一段正文，避免「背景」「目标」这类标题占据摘要。
    if (tokens[index - 1]?.type === 'paragraph_open') return text;
  }
  return fallback;
}

function renderContainer({ token, key, children }: Frame) {
  if (token.type === 'heading_open') {
    // 任务名称已经是页面一级标题，正文标题从下一级开始。
    return createElement(`h${Math.min(6, Number(token.tag[1]) + 1)}`, { key }, children);
  }
  switch (token.tag) {
    case 'a': {
      const href = token.attrGet('href') ?? '';
      if (/^https?:\/\//i.test(href)) return <a key={key} href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
      break;
    }
    case 'ol': return <ol key={key} start={Number(token.attrGet('start') ?? 1)}>{children}</ol>;
    case 'table': return <div key={key} className="task-document-scroll" role="region" aria-label="表格" tabIndex={0}><table>{children}</table></div>;
    case 'th':
    case 'td': {
      const alignment = token.attrGet('style')?.split(':')[1];
      const className = alignment === 'right' || alignment === 'center' ? `task-document-align-${alignment}` : undefined;
      return createElement(token.tag, { key, className }, children);
    }
    default:
      if (containers.has(token.tag)) return createElement(token.tag, { key }, children);
  }
  return <Fragment key={key}>{children}</Fragment>;
}

function renderTokens(tokens: readonly Token[]): ReactNode[] {
  const result: ReactNode[] = [];
  const stack: Frame[] = [];
  for (const [key, token] of tokens.entries()) {
    if (token.hidden) continue;
    const output = stack.at(-1)?.children ?? result;
    if (token.nesting === 1) { stack.push({ token, key, children: [] }); continue; }
    if (token.nesting === -1) {
      const frame = stack.pop();
      if (frame) (stack.at(-1)?.children ?? result).push(renderContainer(frame));
      continue;
    }
    switch (token.type) {
      case 'inline': output.push(<Fragment key={key}>{renderTokens(token.children ?? [])}</Fragment>); break;
      case 'code_inline': output.push(<code key={key}>{token.content}</code>); break;
      case 'code_block':
      case 'fence': output.push(<pre key={key} className="task-document-scroll" role="region" aria-label="代码块" tabIndex={0}><code>{token.content}</code></pre>); break;
      case 'softbreak':
      case 'hardbreak': output.push(<br key={key} />); break;
      case 'hr': output.push(<hr key={key} />); break;
      // 展开任务不应向正文中的图片地址发出请求。
      case 'image': output.push(inlineText(token.children ?? []) || '图片'); break;
      default: output.push(token.content);
    }
  }
  return result;
}

export function TaskMarkdown({ tokens }: { tokens: readonly Token[] }) {
  return <div className="task-document">{renderTokens(tokens)}</div>;
}
