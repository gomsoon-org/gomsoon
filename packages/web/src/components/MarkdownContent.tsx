import { ReplyFile, useReplySource } from "./ReplyFiles";
import { memo, useState } from "react";
import { parseInlineTokens, parseMarkdownBlocks } from "../lib/markdown";

function InlineText({ text, localLinks }: { text: string; localLinks: boolean }) {
  const source = useReplySource();
  const tokens = parseInlineTokens(text);
  return (
    <>
      {tokens.map((tok, idx) => {
        switch (tok.kind) {
          case "code":
            return (
              <code key={idx} className="ws-inline-code gm-mono">
                {tok.value}
              </code>
            );
          case "bold":
          case "italic": {
            const Tag = tok.kind === "bold" ? "strong" : "em";
            return (
              <Tag key={idx}>
                {tok.value.includes("](") ? <InlineText text={tok.value} localLinks={localLinks} /> : tok.value}
              </Tag>
            );
          }
          case "local":
            if (source && localLinks) {
              return <ReplyFile key={JSON.stringify([source.sessionId, source.messageId, tok.path, idx])}
                source={source} path={tok.path} label={tok.label} image={!!tok.image}/>;
            }
            return localLinks && (globalThis as { gomsoonDesktop?: { localLinks?: boolean } }).gomsoonDesktop?.localLinks ? (
              <button key={idx} type="button" className="ws-link ws-local-link" title={tok.path} data-local-path={tok.path}>
                {tok.label}
              </button>
            ) : (
              <span key={idx}>{tok.label === tok.path ? null : tok.label + " "}<code>{tok.path}</code></span>
            );
          case "link":
            return (
              <a
                key={idx}
                href={tok.href}
                target="_blank"
                rel="noopener noreferrer"
                className="ws-link"
              >
                {tok.label}
              </a>
            );
          default:
            return <span key={idx}>{tok.value}</span>;
        }
      })}
    </>
  );
}

function CodeBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code).catch(() => undefined);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };

  return (
    <div className="ws-code-block">
      <div className="ws-code-head gm-mono">
        <span>{language || "text"}</span>
        <button type="button" className="ws-copy-btn" onClick={handleCopy}>
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="ws-code-pre gm-mono">
        <code>{code}</code>
      </pre>
    </div>
  );
}

export const MarkdownContent = memo(function MarkdownContent({ text, localLinks = true }: { text: string; localLinks?: boolean }) {
  const blocks = parseMarkdownBlocks(text);
  if (blocks.length === 0) return null;

  return (
    <div className="ws-markdown">
      {blocks.map((block, idx) => {
        switch (block.kind) {
          case "heading": {
            const Tag = `h${Math.min(block.level + 1, 6)}` as "h2" | "h3" | "h4" | "h5";
            return (
              <Tag key={idx} className={`ws-md-h ws-md-h${block.level}`}>
                <InlineText localLinks={localLinks} text={block.text} />
              </Tag>
            );
          }
          case "code":
            return <CodeBlock key={idx} language={block.language} code={block.code} />;
          case "blockquote":
            return (
              <blockquote key={idx} className="ws-md-quote">
                <InlineText localLinks={localLinks} text={block.text} />
              </blockquote>
            );
          case "list": {
            const ListTag = block.ordered ? "ol" : "ul";
            return (
              <ListTag key={idx} className="ws-md-list">
                {block.items.map((item, itemIdx) => (
                  <li key={itemIdx}>
                    <InlineText localLinks={localLinks} text={item} />
                  </li>
                ))}
              </ListTag>
            );
          }
          case "table":
            return (
              <div key={idx} className="ws-md-table-wrap">
                <table className="ws-md-table">
                  <thead>
                    <tr>
                      {block.headers.map((h, hIdx) => (
                        <th key={hIdx}>
                          <InlineText localLinks={localLinks} text={h} />
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, rIdx) => (
                      <tr key={rIdx}>
                        {row.map((cell, cIdx) => (
                          <td key={cIdx}>
                            <InlineText localLinks={localLinks} text={cell} />
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          default:
            return (
              <p key={idx} className="ws-md-p">
                <InlineText localLinks={localLinks} text={block.text} />
              </p>
            );
        }
      })}
    </div>
  );
});
