import { useMemo, useState } from "react";
import {
  CSV_MAX_CELLS,
  CSV_MAX_COLUMNS,
  CSV_MAX_ROWS,
  parseDelimitedTable,
} from "../lib/csv";
import {
  PREVIEW_MAX_BYTES,
  formatByteSize,
  type RichPreviewKind,
} from "../lib/file-preview";
import { MarkdownContent } from "./MarkdownContent";

interface RichTextPreviewProps {
  text: string;
  byteSize: number;
  kind: RichPreviewKind;
  name: string;
}

export function RichTextPreview({ text, byteSize, kind, name }: RichTextPreviewProps) {
  const [mode, setMode] = useState<"rendered" | "raw">("rendered");
  const [copied, setCopied] = useState(false);

  const effectiveBytes = Math.max(byteSize, text.length);
  const exceedsByteLimit = effectiveBytes > PREVIEW_MAX_BYTES;
  const isTable = kind === "csv" || kind === "tsv";
  const kindLabel = kind === "markdown" ? "Markdown" : kind.toUpperCase();

  const parsedTable = useMemo(() => {
    if (!isTable || exceedsByteLimit) return null;
    return parseDelimitedTable(text, kind === "tsv" ? "\t" : ",");
  }, [isTable, exceedsByteLimit, text, kind]);

  const tableLimit = parsedTable?.exceedsLimit ?? null;
  const oversized = exceedsByteLimit || tableLimit !== null;

  const metaLabel = useMemo(() => {
    if (oversized) {
      return `${kindLabel} · ${formatByteSize(effectiveBytes)} (Raw fallback)`;
    }
    if (parsedTable) {
      return `${kindLabel} · ${parsedTable.rowCount.toLocaleString()} rows × ${parsedTable.columnCount.toLocaleString()} cols`;
    }
    return `${kindLabel} · ${formatByteSize(effectiveBytes)}`;
  }, [oversized, kindLabel, effectiveBytes, parsedTable]);

  const limitDetail = useMemo(() => {
    if (exceedsByteLimit) {
      return `This ${kindLabel} file is ${formatByteSize(effectiveBytes)} (limit: ${formatByteSize(PREVIEW_MAX_BYTES)}). Formatted rendering is skipped so scrolling stays responsive.`;
    }
    if (tableLimit === "rows") {
      return `This ${kindLabel} file has more than ${CSV_MAX_ROWS.toLocaleString()} rows. Table rendering is skipped so scrolling stays responsive.`;
    }
    if (tableLimit === "columns") {
      return `This ${kindLabel} file has more than ${CSV_MAX_COLUMNS.toLocaleString()} columns. Table rendering is skipped so scrolling stays responsive.`;
    }
    return `This ${kindLabel} file exceeds the ${CSV_MAX_CELLS.toLocaleString()}-cell table limit. Table rendering is skipped so scrolling stays responsive.`;
  }, [exceedsByteLimit, kindLabel, effectiveBytes, tableLimit]);

  const handleCopy = () => {
    const write = navigator.clipboard?.writeText?.(text);
    if (!write) return;
    void write
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1400);
      })
      .catch(() => {});
  };

  return (
    <div className="file-preview-root">
      <div className="file-preview-toolbar">
        <span className="file-preview-meta">{metaLabel}</span>
        <div className="file-preview-actions">
          {!oversized && (
            <div className="file-preview-toggle" role="group" aria-label="Preview mode">
              <button
                type="button"
                aria-pressed={mode === "rendered"}
                onClick={() => setMode("rendered")}
              >
                Rendered
              </button>
              <button
                type="button"
                aria-pressed={mode === "raw"}
                onClick={() => setMode("raw")}
              >
                Raw
              </button>
            </div>
          )}
          <button type="button" className="ws-btn file-preview-copy" onClick={handleCopy}>
            {copied ? "Copied" : "Copy raw"}
          </button>
        </div>
      </div>

      {oversized && (
        <div role="status" className="file-preview-notice">
          <strong>Showing raw text — file exceeds preview limit</strong>
          <span>{limitDetail}</span>
        </div>
      )}

      {oversized || mode === "raw" ? (
        <pre
          className="file-preview-raw gm-mono"
          tabIndex={0}
          role="region"
          aria-label={`Raw source of ${name}`}
        >
          {text}
        </pre>
      ) : kind === "markdown" ? (
        <div
          className="file-preview-md-scroll"
          tabIndex={0}
          role="region"
          aria-label={`Rendered Markdown preview of ${name}`}
        >
          <article className="file-preview-sheet" aria-label={name}>
            <MarkdownContent text={text} localLinks={false} />
          </article>
        </div>
      ) : parsedTable && parsedTable.headers.length > 0 ? (
        <div
          className="file-preview-table-wrap"
          tabIndex={0}
          role="region"
          aria-label={`Table preview of ${name}`}
        >
          <table className="file-preview-table" aria-label={name}>
            <thead>
              <tr>
                <th scope="col" className="file-preview-gutter" aria-label="Row number">
                  #
                </th>
                {parsedTable.headers.map((header, idx) => (
                  <th
                    key={idx}
                    scope="col"
                    data-align={parsedTable.alignments[idx] ?? "left"}
                  >
                    {header}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {parsedTable.rows.map((row, rIdx) => (
                <tr key={rIdx}>
                  <th scope="row" className="file-preview-gutter gm-mono">
                    {rIdx + 1}
                  </th>
                  {row.map((cell, cIdx) => {
                    const align = parsedTable.alignments[cIdx] ?? "left";
                    return (
                      <td
                        key={cIdx}
                        data-align={align}
                        className={
                          [
                            align === "right" ? "gm-mono" : "",
                            cell.includes("\n") ? "multiline" : "",
                          ]
                            .filter(Boolean)
                            .join(" ") || undefined
                        }
                      >
                        {cell}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="file-preview-empty" role="status">
          Empty {kindLabel} file.
        </p>
      )}
    </div>
  );
}
