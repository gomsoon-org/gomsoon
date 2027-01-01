import { ReplyFile, useReplySource } from "./ReplyFiles";
import { WebLink } from "./LinkMenu";
import { createContext, memo, useContext, useState } from "react";
import { parseCodeSpanTokens, parseInlineTokens, parseMarkdownBlocks, type InlineToken } from "../lib/markdown";

/** False around text from other people, whose paths are not files on this computer. */
export const LocalLinksContext = createContext(true);

function renderLinkToken(
  tok: Extract<InlineToken, { kind: "local" | "link" }>,
  idx: number,
  localLinks: boolean,
  source: ReturnType<typeof useReplySource>,
  inCode = false,
) {
  if (tok.kind === "local") {
    const desktop = (globalThis as { gomsoonDesktop?: { localLinks?: boolean } }).gomsoonDesktop?.localLinks;
    if (source && localLinks && (!desktop || source.remote || /\.html?$/i.test(tok.path))) {
      return (
        <ReplyFile
          key={JSON.stringify([source.remote, source.sessionId, source.messageId, tok.path, idx])}
          source={source}
          path={tok.path}
          label={tok.label}
          image={!!tok.image}
        />
      );
    }
    if (localLinks && desktop) {
      return (
        <button key={idx} type="button" className="ws-link ws-local-link" title={tok.path} data-local-path={tok.path}>
          {tok.label}
        </button>
      );
    }
    if (inCode) {
      return <span key={idx}>{tok.label}</span>;
    }
    return (
      <span key={idx}>
        {tok.label === tok.path ? null : tok.label + " "}
        <code>{tok.path}</code>
      </span>
    );
  }
  return (
    <WebLink key={idx} href={tok.href}>{tok.label}</WebLink>
  );
}

function InlineTokens({
  tokens,
  localLinks,
  cwd,
  source,
}: {
  tokens: InlineToken[];
  localLinks: boolean;
  cwd?: string;
  source: ReturnType<typeof useReplySource>;
}) {
  return (
    <>
      {tokens.map((tok, idx) => {
        switch (tok.kind) {
          case "code": {
            const inner = parseCodeSpanTokens(tok.value, cwd ? { cwd } : undefined);
            return (
              <code key={idx} className="ws-inline-code gm-mono">
                {inner.map((part, partIdx) =>
                  part.kind === "local" || part.kind === "link"
                    ? renderLinkToken(part, partIdx, localLinks, source, true)
                    : part.kind === "text"
                      ? part.value
                      : null,
                )}
              </code>
            );
          }
          case "bold":
          case "italic": {
            const Tag = tok.kind === "bold" ? "strong" : "em";
            const inner = parseInlineTokens(tok.value, cwd ? { cwd } : undefined);
            return (
              <Tag key={idx}>
                {inner.length === 1 && inner[0]!.kind === "text" ? (
                  inner[0]!.value
                ) : (
                  <InlineTokens tokens={inner} localLinks={localLinks} cwd={cwd} source={source} />
                )}
              </Tag>
            );
          }
          case "local":
          case "link":
            return renderLinkToken(tok, idx, localLinks, source);
          default:
            return <span key={idx}>{tok.value}</span>;
        }
      })}
    </>
  );
}

function InlineText({ text, localLinks, cwd }: { text: string; localLinks: boolean; cwd?: string }) {
  const source = useReplySource();
  const tokens = parseInlineTokens(text, cwd ? { cwd } : undefined);
  return <InlineTokens tokens={tokens} localLinks={localLinks} cwd={cwd} source={source} />;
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

export const MarkdownContent = memo(function MarkdownContent({
  text,
  localLinks: wanted = true,
  cwd,
}: {
  text: string;
  localLinks?: boolean;
  cwd?: string;
}) {
  const blocks = parseMarkdownBlocks(text);
  const localLinks = useContext(LocalLinksContext) && wanted;
  if (blocks.length === 0) return null;

  return (
    <div className="ws-markdown">
      {blocks.map((block, idx) => {
        switch (block.kind) {
          case "heading": {
            const Tag = `h${Math.min(block.level + 1, 6)}` as "h2" | "h3" | "h4" | "h5";
            return (
              <Tag key={idx} className={`ws-md-h ws-md-h${block.level}`}>
                <InlineText localLinks={localLinks} cwd={cwd} text={block.text} />
              </Tag>
            );
          }
          case "code":
            return <CodeBlock key={idx} language={block.language} code={block.code} />;
          case "blockquote":
            return (
              <blockquote key={idx} className="ws-md-quote">
                <InlineText localLinks={localLinks} cwd={cwd} text={block.text} />
              </blockquote>
            );
          case "list": {
            const ListTag = block.ordered ? "ol" : "ul";
            return (
              <ListTag key={idx} className="ws-md-list">
                {block.items.map((item, itemIdx) => (
                  <li key={itemIdx}>
                    <InlineText localLinks={localLinks} cwd={cwd} text={item} />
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
                          <InlineText localLinks={localLinks} cwd={cwd} text={h} />
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, rIdx) => (
                      <tr key={rIdx}>
                        {row.map((cell, cIdx) => (
                          <td key={cIdx}>
                            <InlineText localLinks={localLinks} cwd={cwd} text={cell} />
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
                <InlineText localLinks={localLinks} cwd={cwd} text={block.text} />
              </p>
            );
        }
      })}
    </div>
  );
});
