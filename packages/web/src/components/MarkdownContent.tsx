import { ReplyFile, useReplySource } from "./ReplyFiles";
import { WebLink } from "./LinkMenu";
import { MaskedText, useSecretReveal } from "./MaskedText";
import { createContext, memo, useContext, useState } from "react";
import { maskSecrets } from "@gomsoon/protocol";
import { parseCodeSpanTokens, parseInlineTokens, parseMarkdownBlocks, type InlineToken } from "../lib/markdown";
import { isPreviewableFilePath } from "../lib/file-preview";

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
    if (source && localLinks && (!desktop || source.remote || isPreviewableFilePath(tok.path))) {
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
    <WebLink key={idx} href={tok.href}>
      <MaskedText text={tok.label} idPrefix={`link-${idx}`} />
    </WebLink>
  );
}

function InlineTokens({
  tokens,
  localLinks,
  cwd,
  source,
  idPrefix,
}: {
  tokens: InlineToken[];
  localLinks: boolean;
  cwd?: string;
  source: ReturnType<typeof useReplySource>;
  idPrefix: string;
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
                      ? <MaskedText key={partIdx} text={part.value} idPrefix={`${idPrefix}-c${idx}-${partIdx}`} />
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
                  <MaskedText text={inner[0]!.value} idPrefix={`${idPrefix}-e${idx}`} />
                ) : (
                  <InlineTokens tokens={inner} localLinks={localLinks} cwd={cwd} source={source} idPrefix={`${idPrefix}-e${idx}`} />
                )}
              </Tag>
            );
          }
          case "local":
          case "link":
            return renderLinkToken(tok, idx, localLinks, source);
          default:
            return <span key={idx}><MaskedText text={tok.value} idPrefix={`${idPrefix}-t${idx}`} /></span>;
        }
      })}
    </>
  );
}

function InlineText({ text, localLinks, cwd, idPrefix }: { text: string; localLinks: boolean; cwd?: string; idPrefix: string }) {
  const source = useReplySource();
  const tokens = parseInlineTokens(text, cwd ? { cwd } : undefined);
  return <InlineTokens tokens={tokens} localLinks={localLinks} cwd={cwd} source={source} idPrefix={idPrefix} />;
}

function CodeBlock({ language, code, idPrefix }: { language: string; code: string; idPrefix: string }) {
  const [copied, setCopied] = useState(false);
  const reveal = useSecretReveal();

  const handleCopy = () => {
    const toCopy = reveal ? reveal.maskForCopy(code, idPrefix) : maskSecrets(code, { idPrefix });
    void navigator.clipboard?.writeText(toCopy).catch(() => undefined);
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
        <code><MaskedText text={code} idPrefix={idPrefix} /></code>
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
            const Tag = `h${Math.min(block.level + 1, 6)}` as "h2" | "h3" | "h4" | "h5" | "h6";
            return (
              <Tag key={idx} className={`ws-md-h ws-md-h${block.level}`}>
                <InlineText localLinks={localLinks} cwd={cwd} text={block.text} idPrefix={`md-h${idx}`} />
              </Tag>
            );
          }
          case "hr":
            return <hr key={idx} className="ws-md-hr" />;
          case "task-list":
            return (
              <ul key={idx} className="ws-md-task-list">
                {block.items.map((item, itemIdx) => (
                  <li key={itemIdx} className={item.checked ? "checked" : undefined}>
                    <label>
                      <input type="checkbox" checked={item.checked} disabled />
                      <span>
                        <InlineText localLinks={localLinks} cwd={cwd} text={item.text} idPrefix={`md-tl${idx}-${itemIdx}`} />
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            );
          case "code":
            return <CodeBlock key={idx} language={block.language} code={block.code} idPrefix={`md-code${idx}`} />;
          case "blockquote":
            return (
              <blockquote key={idx} className="ws-md-quote">
                <InlineText localLinks={localLinks} cwd={cwd} text={block.text} idPrefix={`md-q${idx}`} />
              </blockquote>
            );
          case "list": {
            const ListTag = block.ordered ? "ol" : "ul";
            return (
              <ListTag key={idx} className="ws-md-list">
                {block.items.map((item, itemIdx) => (
                  <li key={itemIdx}>
                    <InlineText localLinks={localLinks} cwd={cwd} text={item} idPrefix={`md-l${idx}-${itemIdx}`} />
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
                        <th key={hIdx} style={block.alignments?.[hIdx] ? { textAlign: block.alignments[hIdx] } : undefined}>
                          <InlineText localLinks={localLinks} cwd={cwd} text={h} idPrefix={`md-th${idx}-${hIdx}`} />
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, rIdx) => (
                      <tr key={rIdx}>
                        {row.map((cell, cIdx) => (
                          <td key={cIdx} style={block.alignments?.[cIdx] ? { textAlign: block.alignments[cIdx] } : undefined}>
                            <InlineText localLinks={localLinks} cwd={cwd} text={cell} idPrefix={`md-td${idx}-${rIdx}-${cIdx}`} />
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
                <InlineText localLinks={localLinks} cwd={cwd} text={block.text} idPrefix={`md-p${idx}`} />
              </p>
            );
        }
      })}
    </div>
  );
});
