import { memo, useMemo } from 'react';
import { utteranceIdFromHref } from '@shared/index';
import { parseMarkdown, type Block, type Inline } from '../lib/markdown';

type Props = {
  source: string;
  /** A citation was activated: go to that sentence of the transcript. */
  onCite?: (utteranceId: string) => void;
};

/**
 * Renders meeting notes. Links are of two kinds only: a citation
 * (`#u-<sentence>`), which becomes a button that jumps to the sentence, and an
 * https link, which the main process opens in the system browser. Any other
 * target is shown as its text.
 */
export const Markdown = memo(function Markdown({ source, onCite }: Props): React.JSX.Element {
  const blocks = useMemo(() => parseMarkdown(source), [source]);
  return <div className="markdown">{blocks.map((block, i) => renderBlock(block, i, onCite))}</div>;
});

function renderBlock(block: Block, key: number, onCite: Props['onCite']): React.JSX.Element {
  switch (block.type) {
    case 'heading': {
      // The page has its own h1 (the meeting title); notes headings start one level below.
      const Tag = (['h2', 'h3', 'h4', 'h5'] as const)[block.level - 1]!;
      return <Tag key={key}>{renderInline(block.content, onCite)}</Tag>;
    }
    case 'paragraph':
      return <p key={key}>{renderInline(block.content, onCite)}</p>;
    case 'rule':
      return <hr key={key} />;
    case 'list': {
      const Tag = block.ordered ? 'ol' : 'ul';
      return (
        <Tag key={key}>
          {block.items.map((item, i) => (
            <li key={i}>
              {renderInline(item.content, onCite)}
              {item.children.map((child, j) => renderBlock(child, j, onCite))}
            </li>
          ))}
        </Tag>
      );
    }
  }
}

function renderInline(nodes: Inline[], onCite: Props['onCite']): React.ReactNode[] {
  return nodes.map((node, i) => {
    switch (node.type) {
      case 'text':
        return node.text;
      case 'strong':
        return <strong key={i}>{renderInline(node.children, onCite)}</strong>;
      case 'em':
        return <em key={i}>{renderInline(node.children, onCite)}</em>;
      case 'code':
        return <code key={i}>{node.text}</code>;
      case 'link': {
        const cited = utteranceIdFromHref(node.href);
        if (cited) {
          return (
            <button key={i} type="button" className="citation" data-utterance-id={cited} title="Show this in the transcript" onClick={() => onCite?.(cited)}>
              {renderInline(node.children, onCite)}
            </button>
          );
        }
        if (node.href.startsWith('https://')) {
          return (
            <a key={i} href={node.href} target="_blank" rel="noreferrer">
              {renderInline(node.children, onCite)}
            </a>
          );
        }
        return <span key={i}>{renderInline(node.children, onCite)}</span>;
      }
    }
  });
}
