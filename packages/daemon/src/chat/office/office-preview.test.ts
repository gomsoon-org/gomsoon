import { afterEach, describe, expect, it } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync, strToU8 } from "fflate";
import { convertOfficeBuffer } from "./render.js";
import { OfficePreviewCache } from "./cache.js";
import { buildMacSeatbeltProfile, extractAsarArchivePath, runIsolatedOfficeWorker } from "./sandbox.js";

const hasRealSandbox = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

function makeMinimalDocx(bodyXml: string, extraEntries: Record<string, Uint8Array> = {}): Buffer {
  const entries: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Default Extension="xml" ContentType="application/xml"/>
        <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      </Types>`,
    ),
    "_rels/.rels": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
      </Relationships>`,
    ),
    "word/document.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>${bodyXml}</w:body>
      </w:document>`,
    ),
    ...extraEntries,
  };
  return Buffer.from(zipSync(entries));
}

function makeMinimalXlsx(): Buffer {
  const entries: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Default Extension="xml" ContentType="application/xml"/>
      </Types>`,
    ),
    "xl/workbook.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <sheets>
          <sheet name="Summary" sheetId="1" r:id="rId1"/>
          <sheet name="Detail" sheetId="2" r:id="rId2"/>
        </sheets>
      </workbook>`,
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
        <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
      </Relationships>`,
    ),
    "xl/sharedStrings.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <si><t>Category</t></si>
        <si><t>Amount</t></si>
        <si><t>Relay VPS</t></si>
        <si><t>&lt;script&gt;alert(1)&lt;/script&gt;</t></si>
      </sst>`,
    ),
    "xl/worksheets/sheet1.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <sheetData>
          <row r="1">
            <c r="A1" t="s"><v>0</v></c>
            <c r="B1" t="s"><v>1</v></c>
          </row>
          <row r="2">
            <c r="A2" t="s"><v>2</v></c>
            <c r="B2"><v>72.5</v></c>
          </row>
          <row r="3">
            <c r="A3" t="s"><v>3</v></c>
            <c r="B3" t="inlineStr"><is><t>Merged Note</t></is></c>
          </row>
        </sheetData>
        <mergeCells count="1"><mergeCell ref="B3:C3"/></mergeCells>
      </worksheet>`,
    ),
    "xl/worksheets/sheet2.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <sheetData>
          <row r="1"><c r="A1" t="inlineStr"><is><t>Second Sheet Value</t></is></c></row>
        </sheetData>
      </worksheet>`,
    ),
  };
  return Buffer.from(zipSync(entries));
}

function makeMinimalPptx(): Buffer {
  const entries: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Default Extension="xml" ContentType="application/xml"/>
      </Types>`,
    ),
    "ppt/presentation.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <p:sldIdLst>
          <p:sldId id="256" r:id="rId1"/>
          <p:sldId id="257" r:id="rId2"/>
        </p:sldIdLst>
        <p:sldSz cx="9144000" cy="5143500"/>
      </p:presentation>`,
    ),
    "ppt/_rels/presentation.xml.rels": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
        <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
      </Relationships>`,
    ),
    "ppt/slides/slide1.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <p:cSld><p:spTree>
          <p:sp>
            <p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
            <p:txBody><a:p><a:r><a:t>Q3 Architecture</a:t></a:r></a:p></p:txBody>
          </p:sp>
          <p:sp>
            <p:nvSpPr><p:cNvPr id="3" name="Content 2"/><p:cNvSpPr/><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr>
            <p:txBody><a:p><a:r><a:t>Isolated preview without external binaries</a:t></a:r></a:p></p:txBody>
          </p:sp>
        </p:spTree></p:cSld>
      </p:sld>`,
    ),
    "ppt/slides/_rels/slide1.xml.rels": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
      </Relationships>`,
    ),
    "ppt/notesSlides/notesSlide1.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <p:cSld><p:spTree>
          <p:sp>
            <p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
            <p:txBody><a:p><a:r><a:t>Speaker note for slide one</a:t></a:r></a:p></p:txBody>
          </p:sp>
        </p:spTree></p:cSld>
      </p:notes>`,
    ),
    "ppt/slides/slide2.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
      <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <p:cSld><p:spTree>
          <p:sp>
            <p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
            <p:txBody><a:p><a:r><a:t>Slide Two Summary</a:t></a:r></a:p></p:txBody>
          </p:sp>
        </p:spTree></p:cSld>
      </p:sld>`,
    ),
  };
  return Buffer.from(zipSync(entries));
}

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("office preview renderer", () => {
  it("converts docx, xlsx, and pptx buffers into sanitized Paper Sheet HTML", async () => {
    const docx = makeMinimalDocx(`<w:p><w:r><w:t>Hello Roadmap</w:t></w:r></w:p>`);
    const docxHtml = await convertOfficeBuffer(docx, "docx", "roadmap.docx");
    expect(docxHtml).toContain("Hello Roadmap");
    expect(docxHtml).toContain("DOCX");
    expect(docxHtml).toContain("roadmap.docx");

    const xlsxHtml = await convertOfficeBuffer(makeMinimalXlsx(), "xlsx", "budget.xlsx");
    expect(xlsxHtml).toContain("Summary");
    expect(xlsxHtml).toContain("Detail");
    expect(xlsxHtml).toContain("Relay VPS");
    expect(xlsxHtml).toContain("72.5");
    expect(xlsxHtml).toContain("Second Sheet Value");
    expect(xlsxHtml).toContain('colspan="2"');
    expect(xlsxHtml).not.toContain("<script>alert(1)</script>");
    expect(xlsxHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");

    const pptxHtml = await convertOfficeBuffer(makeMinimalPptx(), "pptx", "deck.pptx");
    expect(pptxHtml).toContain("Q3 Architecture");
    expect(pptxHtml).toContain("Isolated preview without external binaries");
    expect(pptxHtml).toContain("Speaker note for slide one");
    expect(pptxHtml).toContain("Slide Two Summary");
    expect(pptxHtml).toContain("1 / 2");
  });

  it("handles grouped PPTX shapes, huge XLSX merges, preserved-space values, and numeric entities", async () => {
    const groupedPptx = Buffer.from(
      zipSync({
        "ppt/presentation.xml": strToU8(
          `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="5143500"/></p:presentation>`,
        ),
        "ppt/_rels/presentation.xml.rels": strToU8(
          `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>`,
        ),
        "ppt/slides/slide1.xml": strToU8(
          `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:grpSp><p:sp><p:nvSpPr><p:cNvPr id="2" name="G"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:txBody><a:p><a:r><a:t>Grouped&#8217;s Text</a:t></a:r></a:p></p:txBody></p:sp></p:grpSp></p:spTree></p:cSld></p:sld>`,
        ),
      }),
    );
    const pptxHtml = await convertOfficeBuffer(groupedPptx, "pptx", "grouped.pptx");
    expect(pptxHtml).toContain("Grouped\u2019s Text");

    const hugeMergeXlsx = Buffer.from(
      zipSync({
        "xl/workbook.xml": strToU8(
          `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Big" sheetId="1" r:id="rId1"/></sheets></workbook>`,
        ),
        "xl/_rels/workbook.xml.rels": strToU8(
          `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
        ),
        "xl/sharedStrings.xml": strToU8(
          `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si>\n  <r><t>Rich</t></r>\n  <r><t>Text</t></r>\n</si></sst>`,
        ),
        "xl/worksheets/sheet1.xml": strToU8(
          `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v xml:space="preserve">0</v></c></row></sheetData><mergeCells count="1"><mergeCell ref="A1:Z1048576"/></mergeCells></worksheet>`,
        ),
      }),
    );
    const xlsxHtml = await convertOfficeBuffer(hugeMergeXlsx, "xlsx", "big.xlsx");
    expect(xlsxHtml).toContain("RichText");
    expect(xlsxHtml).not.toContain("[object Object]");

    // R3, R4, R5, R6 regressions: uncached formulas, pure times, 1904 dates, ordered PPTX breaks, chart placeholder.
    const r3r6Xlsx = Buffer.from(
      zipSync({
        "xl/workbook.xml": strToU8(
          `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><workbookPr date1904="1"/><sheets><sheet name="Calc" sheetId="1" r:id="rId1"/></sheets></workbook>`,
        ),
        "xl/_rels/workbook.xml.rels": strToU8(
          `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
        ),
        "xl/styles.xml": strToU8(
          `<?xml version="1.0"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="20"/><xf numFmtId="14"/></cellXfs></styleSheet>`,
        ),
        "xl/worksheets/sheet1.xml": strToU8(
          `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><f>SUM(B1:B2)</f></c><c r="B1" s="1"><v>0.3958333333</v></c><c r="C1" s="2"><v>44925</v></c></row></sheetData></worksheet>`,
        ),
      }),
    );
    const r3r6Html = await convertOfficeBuffer(r3r6Xlsx, "xlsx", "calc.xlsx");
    expect(r3r6Html).toContain("=SUM(B1:B2)");
    expect(r3r6Html).toContain("09:30");
    expect(r3r6Html).not.toContain("1899-12-30");
    expect(r3r6Html).toContain("2026-12-31");

    const r4r5Pptx = Buffer.from(
      zipSync({
        "ppt/presentation.xml": strToU8(
          `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="5143500"/></p:presentation>`,
        ),
        "ppt/_rels/presentation.xml.rels": strToU8(
          `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>`,
        ),
        "ppt/slides/slide1.xml": strToU8(
          `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="T"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Q3 Results</a:t></a:r><a:br/><a:r><a:t>Summary</a:t></a:r></a:p></p:txBody></p:sp><p:graphicFrame><a:graphic><a:graphicData><c:chart/></a:graphicData></a:graphic></p:graphicFrame></p:spTree></p:cSld></p:sld>`,
        ),
      }),
    );
    const r4r5Html = await convertOfficeBuffer(r4r5Pptx, "pptx", "chart.pptx");
    expect(r4r5Html).toContain("Q3 Results<br>Summary");
    expect(r4r5Html).toContain("Chart not shown in preview.");

    // Pass 3 regressions: mc:AlternateContent + table <a:br/>, XLSX x: prefix + duration + fullCalcOnLoad + currency notice, DOCX tracked-changes/header notice.
    const pass3Pptx = Buffer.from(
      zipSync({
        "ppt/presentation.xml": strToU8(
          `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="5143500"/></p:presentation>`,
        ),
        "ppt/_rels/presentation.xml.rels": strToU8(
          `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>`,
        ),
        "ppt/slides/slide1.xml": strToU8(
          `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><p:cSld><p:spTree><mc:AlternateContent><mc:Choice Requires="a14"><p:sp><p:nvSpPr><p:cNvPr id="1" name="Alt"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:txBody><a:p><a:r><a:t>ChoiceOnly</a:t></a:r></a:p></p:txBody></p:sp></mc:Choice><mc:Fallback><p:sp><p:nvSpPr><p:cNvPr id="1" name="Alt"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:txBody><a:p><a:r><a:t>FallbackText</a:t></a:r></a:p></p:txBody></p:sp></mc:Fallback></mc:AlternateContent><p:sp><p:nvSpPr><p:cNvPr id="2" name="T"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Payment due in 30 days</a:t></a:r></a:p></p:txBody></p:sp><p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>10</a:t></a:r><a:br/><a:r><a:t>20</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame></p:spTree></p:cSld></p:sld>`,
        ),
      }),
    );
    const pass3PptxHtml = await convertOfficeBuffer(pass3Pptx, "pptx", "alt.pptx");
    expect(pass3PptxHtml).toContain("FallbackText");
    expect(pass3PptxHtml).not.toContain("ChoiceOnly");
    expect(pass3PptxHtml).toContain('<h2 class="slide-title">Payment due in 30 days</h2>');
    expect(pass3PptxHtml).toContain("10<br>20");

    const pass3Xlsx = Buffer.from(
      zipSync({
        "xl/workbook.xml": strToU8(
          `<?xml version="1.0"?><x:workbook xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><x:sheets><x:sheet name="Prefixed" sheetId="1" r:id="rId1"/></x:sheets><x:calcPr fullCalcOnLoad="1"/></x:workbook>`,
        ),
        "xl/_rels/workbook.xml.rels": strToU8(
          `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
        ),
        "xl/styles.xml": strToU8(
          `<?xml version="1.0"?><x:styleSheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:numFmts count="1"><x:numFmt numFmtId="164" formatCode="[h]:mm"/></x:numFmts><x:cellXfs count="3"><x:xf numFmtId="0"/><x:xf numFmtId="164"/><x:xf numFmtId="44"/></x:cellXfs></x:styleSheet>`,
        ),
        "xl/worksheets/sheet1.xml": strToU8(
          `<?xml version="1.0"?><x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData><x:row r="1"><x:c r="A1" s="1"><x:v>1.5</x:v></x:c><x:c r="B1" s="2"><x:v>1000</x:v></x:c><x:c r="C1"><x:f t="shared" si="0"/></x:c></x:row></x:sheetData></x:worksheet>`,
        ),
      }),
    );
    const pass3XlsxHtml = await convertOfficeBuffer(pass3Xlsx, "xlsx", "prefixed.xlsx");
    expect(pass3XlsxHtml).toContain("36:00");
    expect(pass3XlsxHtml).toContain("=(formula)");
    expect(pass3XlsxHtml).toContain("marked for recalculation on open");
    expect(pass3XlsxHtml).toContain("number formatting");

    const pass3Docx = makeMinimalDocx(
      `<w:p><w:pPr><w:pStyle w:val="ListNumber"/></w:pPr><w:ins w:id="1"><w:r><w:t>Edited</w:t></w:r></w:ins></w:p><w:p><w:fldSimple w:instr=" PAGE "/><w:r><w:t>Figure </w:t></w:r><w:fldSimple w:instr=" SEQ Figure "><w:r><w:t>3</w:t></w:r></w:fldSimple><w:r><w:t>: Revenue</w:t></w:r></w:p>`,
      {
        "word/header1.xml": strToU8(`<?xml version="1.0"?><w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>`),
        "word/diagrams/data1.xml": strToU8(`<?xml version="1.0"?><dgm/>`),
        "word/styles.xml": strToU8(
          `<?xml version="1.0"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:styleId="ListNumber"><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr></w:style></w:styles>`,
        ),
      },
    );
    const pass3DocxHtml = await convertOfficeBuffer(pass3Docx, "docx", "contract.docx");
    expect(pass3DocxHtml).toContain("tracked changes");
    expect(pass3DocxHtml).toContain("headers/footers");
    expect(pass3DocxHtml).toContain("SmartArt diagrams");
    expect(pass3DocxHtml).toContain("List numbering in preview may differ");
    expect(pass3DocxHtml).toContain("Figure 3: Revenue");

    // Pass 4 regressions: empty Fallback falls back to Choice, XLSX seconds in date-times & [mm]:ss.
    const emptyFallbackPptx = Buffer.from(
      zipSync({
        "ppt/presentation.xml": strToU8(
          `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="5143500"/></p:presentation>`,
        ),
        "ppt/_rels/presentation.xml.rels": strToU8(
          `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>`,
        ),
        "ppt/slides/slide1.xml": strToU8(
          `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><p:cSld><p:spTree><mc:AlternateContent><mc:Choice Requires="a14"><p:sp><p:nvSpPr><p:cNvPr id="1" name="Eq"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:txBody><a:p><a:r><a:t>Area formula</a:t></a:r></a:p></p:txBody></p:sp><m:oMath/></mc:Choice><mc:Fallback/></mc:AlternateContent></p:spTree></p:cSld></p:sld>`,
        ),
      }),
    );
    const emptyFallbackHtml = await convertOfficeBuffer(emptyFallbackPptx, "pptx", "eq.pptx");
    expect(emptyFallbackHtml).toContain("Area formula");
    expect(emptyFallbackHtml).toContain("Equation not shown in preview.");

    const secondsXlsx = Buffer.from(
      zipSync({
        "xl/workbook.xml": strToU8(
          `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Times" sheetId="1" r:id="rId1"/></sheets></workbook>`,
        ),
        "xl/_rels/workbook.xml.rels": strToU8(
          `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
        ),
        "xl/styles.xml": strToU8(
          `<?xml version="1.0"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm:ss"/><numFmt numFmtId="165" formatCode="[mm]:ss"/></numFmts><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs></styleSheet>`,
        ),
        "xl/worksheets/sheet1.xml": strToU8(
          `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" s="1"><v>45292.52425925926</v></c><c r="B1" s="2"><v>0.025</v></c></row></sheetData></worksheet>`,
        ),
      }),
    );
    const secondsHtml = await convertOfficeBuffer(secondsXlsx, "xlsx", "sec.xlsx");
    expect(secondsHtml).toContain("2024-01-01 12:34:56");
    expect(secondsHtml).toContain("00:36:00");
  });

  it("rejects encrypted OLE2 files, corrupt archives, and XXE entity declarations", async () => {
    const ole2 = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00]);
    await expect(convertOfficeBuffer(ole2, "docx", "locked.docx")).rejects.toMatchObject({
      code: "office_file_encrypted",
    });

    await expect(convertOfficeBuffer(Buffer.from("not a zip"), "xlsx", "bad.xlsx")).rejects.toMatchObject({
      code: "office_conversion_failed",
    });

    const xxeDocx = makeMinimalDocx(
      `<w:p><w:r><w:t>ok</w:t></w:r></w:p>`,
      {
        "word/document.xml": strToU8(
          `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>&xxe;</w:t></w:r></w:p></w:body></w:document>`,
        ),
      },
    );
    await expect(convertOfficeBuffer(xxeDocx, "docx", "xxe.docx")).rejects.toMatchObject({
      code: "office_conversion_failed",
    });
  });
});

describe("isolated office worker and cache", () => {
  it("builds a macOS Seatbelt profile that denies network and restricts writes to output dir", () => {
    const profile = buildMacSeatbeltProfile({
      homeDir: "/Users/dev",
      inputDir: "/tmp/office-in",
      outputDir: "/tmp/office-out",
      allowedReadDirs: ["/Users/dev/app", "/Users/dev", "/"],
    });
    expect(profile).toContain("(deny network*)");
    expect(profile).toContain("(deny lsopen)");
    expect(profile).toContain("(deny appleevent-send)");
    expect(profile).toContain("(deny process-fork)");
    expect(profile).toContain("(deny signal)");
    expect(profile).toContain("(allow signal (target self))");
    expect(profile).toContain('(deny sysctl-read (sysctl-name-prefix "kern.procargs"))');
    expect(profile).toContain("(deny mach-lookup)");
    expect(profile).toContain("(deny user-preference*)");
    expect(profile).toContain("(deny ipc-posix-shm*)");
    expect(profile).toContain('(deny file-read-xattr (subpath "/Users/dev"))');
    expect(profile).toContain('(subpath "/private/etc")');
    expect(profile).toContain('(subpath "/private/var/tmp")');
    expect(profile).toContain("(deny file-write*)");
    expect(profile).toContain('(subpath "/tmp/office-out")');
    expect(profile).not.toContain('(allow file-write*\n  (subpath "/tmp/office-in")');
    expect(profile).toContain('(subpath "/Users/dev")');
    expect(profile).toContain('(subpath "/private/tmp")');
    // Must refuse read grants that equal or contain homeDir.
    const allowSection = profile.split("(allow file-read-data")[1]?.split("(deny file-write*)")[0] ?? "";
    expect(allowSection).not.toContain('(subpath "/Users/dev")');
    expect(allowSection).not.toContain('(subpath "/")');
    expect(extractAsarArchivePath("/Applications/Gomsoon.app/Contents/Resources/app.asar/node_modules/@gomsoon/daemon/dist/chat/office/worker.js"))
      .toBe("/Applications/Gomsoon.app/Contents/Resources/app.asar");
    expect(extractAsarArchivePath("/Users/dev/gomsoon/packages/daemon/dist/chat/office/worker.js")).toBeNull();
  });

  it.skipIf(process.platform !== "darwin")(
    "enforces network denial (with localhost control), output-only writes, home read denial, and symlink output rejection under macOS sandbox-exec",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "seatbelt-check-"));
      tempDirs.push(root);
      const fakeHome = join(root, "home");
      const inDir = join(root, "in");
      const outDir = join(root, "out");
      await mkdir(fakeHome);
      await mkdir(inDir);
      await mkdir(outDir);
      await writeFile(join(fakeHome, "secret.txt"), "top-secret");

      const homeReal = await realpath(fakeHome);
      const inReal = await realpath(inDir);
      const outReal = await realpath(outDir);
      const profilePath = join(root, "test.sb");
      await writeFile(
        profilePath,
        buildMacSeatbeltProfile({
          homeDir: homeReal,
          inputDir: inReal,
          outputDir: outReal,
          allowedReadDirs: [],
        }),
      );

      // Write inside outputDir succeeds.
      execFileSync("/usr/bin/sandbox-exec", ["-f", profilePath, "/bin/sh", "-c", `echo ok > "${outReal}/ok.txt"`]);

      // Write outside outputDir (into inputDir) must fail.
      expect(() =>
        execFileSync("/usr/bin/sandbox-exec", ["-f", profilePath, "/bin/sh", "-c", `echo no > "${inReal}/escape.txt"`], {
          stdio: "ignore",
        }),
      ).toThrow();

      // Reading secret inside homeDir must fail.
      expect(() =>
        execFileSync("/usr/bin/sandbox-exec", ["-f", profilePath, "/bin/cat", join(homeReal, "secret.txt")], {
          stdio: "ignore",
        }),
      ).toThrow();

      // Localhost network control: unsandboxed request succeeds, sandboxed request fails.
      const server = createServer((_req, res) => {
        res.end("ok");
      });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      try {
        const { stdout: control } = await execFileAsync("/usr/bin/curl", ["-sS", "--max-time", "2", `http://127.0.0.1:${port}`]);
        expect(control).toBe("ok");
        await expect(
          execFileAsync("/usr/bin/sandbox-exec", ["-f", profilePath, "/usr/bin/curl", "-sS", "--max-time", "2", `http://127.0.0.1:${port}`]),
        ).rejects.toThrow();
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
      }

      // Symlink left at output path by a malicious worker (no fork needed) must be rejected (O_NOFOLLOW / realpath).
      const fakeWorker = join(root, "symlink-worker.cjs");
      await writeFile(
        fakeWorker,
        `#!${process.execPath}\nconst fs = require("node:fs");\nconst out = process.argv.find(a => a.endsWith("/preview.html"));\nif (out) fs.symlinkSync(${JSON.stringify(join(homeReal, "secret.txt"))}, out);\n`,
        { mode: 0o755 },
      );
      await expect(
        runIsolatedOfficeWorker(Buffer.from("x"), "docx", "symlink.docx", {
          nodeExecPath: fakeWorker,
        }),
      ).rejects.toThrow("Converted Office preview output failed safety validation.");
    },
  );

  it.skipIf(!hasRealSandbox)("runs the real isolated worker subprocess for docx, xlsx, and pptx", async () => {
    const docxHtml = await runIsolatedOfficeWorker(
      makeMinimalDocx(`<w:p><w:r><w:t>Isolated Subprocess Docx</w:t></w:r></w:p>`),
      "docx",
      "isolated.docx",
    );
    expect(docxHtml).toContain("Isolated Subprocess Docx");
    expect(docxHtml).toContain("DOCX");

    const xlsxHtml = await runIsolatedOfficeWorker(makeMinimalXlsx(), "xlsx", "isolated.xlsx");
    expect(xlsxHtml).toContain("Relay VPS");
    expect(xlsxHtml).toContain("Second Sheet Value");

    const pptxHtml = await runIsolatedOfficeWorker(makeMinimalPptx(), "pptx", "isolated.pptx");
    expect(pptxHtml).toContain("Q3 Architecture");
    expect(pptxHtml).toContain("Speaker note for slide one");
  });

  it("fails closed when isolation runtime is unavailable on macOS or Linux", async () => {
    const docx = makeMinimalDocx(`<w:p><w:r><w:t>Isolated</w:t></w:r></w:p>`);
    await expect(
      runIsolatedOfficeWorker(docx, "docx", "test.docx", {
        sandboxExecPath: "/nonexistent/sandbox-exec",
        forcePlatform: "darwin",
      }),
    ).rejects.toMatchObject({
      code: "office_runtime_unavailable",
    });

    await expect(
      runIsolatedOfficeWorker(docx, "docx", "test.docx", {
        bwrapPath: "/nonexistent/bwrap",
        forcePlatform: "linux",
      }),
    ).rejects.toMatchObject({
      code: "office_runtime_unavailable",
    });
  });

  it("caches by content hash, invalidates on content change, deduplicates concurrent calls, and enforces disk limit", async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), "office-cache-"));
    tempDirs.push(cacheDir);
    let runs = 0;
    const converter = async (buf: Buffer, ext: "docx" | "xlsx" | "pptx", name: string) => {
      runs += 1;
      return `<html><body>${ext}:${name}:${buf.toString("utf8")}:${"x".repeat(400)}</body></html>`;
    };

    const cache = new OfficePreviewCache({
      cacheDir,
      maxBytes: 900,
      converter,
    });

    const a1 = Buffer.from("doc-v1");
    const [r1, r2] = await Promise.all([
      cache.getOrConvert(a1, "docx", "report.docx"),
      cache.getOrConvert(a1, "docx", "report.docx"),
    ]);
    expect(runs).toBe(1);
    expect(r1.cacheKey).toBe(r2.cacheKey);
    expect(r1.html.toString("utf8")).toContain("doc-v1");

    // Second read hits disk cache without re-running converter.
    const r3 = await cache.getOrConvert(a1, "docx", "report.docx");
    expect(runs).toBe(1);
    expect(r3.cacheKey).toBe(r1.cacheKey);

    // Content change invalidates cache and runs converter again.
    const a2 = Buffer.from("doc-v2");
    const r4 = await cache.getOrConvert(a2, "docx", "report.docx");
    expect(runs).toBe(2);
    expect(r4.cacheKey).not.toBe(r1.cacheKey);
    expect(r4.html.toString("utf8")).toContain("doc-v2");

    // Adding a third document exceeds 900-byte limit and evicts older cache entries.
    const a3 = Buffer.from("doc-v3");
    await cache.getOrConvert(a3, "docx", "report3.docx");
    const files = (await readdir(cacheDir)).filter(f => f.endsWith(".html"));
    let total = 0;
    for (const file of files) {
      total += (await stat(join(cacheDir, file))).size;
    }
    expect(total).toBeLessThanOrEqual(900);
    expect(files.length).toBeLessThanOrEqual(2);
  });
});
