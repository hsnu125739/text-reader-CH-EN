/**
 * 輕量程式化 PDF 1.4 產生器（供測試產生真實二進位 PDF 位元組）：
 * - 支援 Type1 標準英文字型（Helvetica / Helvetica-Bold）
 * - 支援內嵌 Type0 + /ToUnicode CMap，讓 pdfjs-dist 正確解碼真實繁體中文字元與座標
 */

export interface PdfTextDrawOp {
  text: string;
  x: number;
  y: number;
  fontSize: number;
  font?: 'regular' | 'bold' | 'cjk' | 'cjk-bold' | 'cjk-serif';
  /** 以 PDF Text Rendering Mode 2（Fill + Stroke）模擬粗體 */
  fakeBold?: boolean;
  /** 選用旋轉矩陣 [a, b, c, d]，預設為水平 [1, 0, 0, 1] */
  matrix?: [number, number, number, number];
  /**
   * 選用 tagged PDF 結構角色（如 'H1'／'H2'／'Caption'／'Note'／
   * 'Artifact'）：此 op 以 marked content（MCID）包裹，並在
   * StructTreeRoot 產生對應 StructElem，供結構樹提示路徑測試。
   */
  structRole?: string;
  /**
   * 選用文字填色 RGB（各 0–1）：以 `r g b rg` 設定非描邊填色，
   * 供 operator list 填色擷取（setFillRGBColor）路徑測試。
   * 同頁任一 op 有填色時，其餘 op 明確設回黑色，避免狀態洩漏。
   */
  fillRgb?: [number, number, number];
}

export interface PdfPageSpec {
  width?: number;
  height?: number;
  ops: PdfTextDrawOp[];
  /** 選用直線路徑（供測試 opList 水平／垂直分隔線切頁） */
  lines?: { x1: number; y1: number; x2: number; y2: number }[];
  /** 選用不可見 eoClip 裁切矩形（供確認裁切框不被誤判為分隔線） */
  clipRects?: { x: number; y: number; w: number; h: number }[];
  /**
   * 選用圓角矩形路徑（貝茲曲線，pattern-rects v3.1 測試用）：
   * 描邊繪製，fillRgb 指定時先填色再描邊（同 Google 文件問題框）。
   */
  roundedRects?: {
    x: number;
    y: number;
    w: number;
    h: number;
    r: number;
    fillRgb?: [number, number, number];
  }[];
  /**
   * 選用頁面內容變換矩陣 [a, b, c, d, e, f]：內容串流開頭以
   * `a b c d e f cm` 套用，供 operator list transform／矩陣運算路徑測試。
   * ops／lines 座標皆在變換後空間撰寫。
   */
  transform?: [number, number, number, number, number, number];
}

function escapePdfLiteral(str: string): string {
  return str
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function toHex2(n: number): string {
  return n.toString(16).toUpperCase().padStart(2, '0');
}

function toHex4(n: number): string {
  return n.toString(16).toUpperCase().padStart(4, '0');
}

function buildCjkToUnicodeCmap(charToCode: Map<string, number>): string {
  const entries: string[] = [];
  for (const [ch, code] of charToCode) {
    const codePoint = ch.codePointAt(0)!;
    entries.push(`<${toHex2(code)}> <${toHex4(codePoint)}>`);
  }

  // 每段 bfchar 最多 100 筆（PDF CMap 規範）
  const chunks: string[] = [];
  for (let i = 0; i < entries.length; i += 100) {
    const slice = entries.slice(i, i + 100);
    chunks.push(`${slice.length} beginbfchar\n${slice.join('\n')}\nendbfchar`);
  }

  return [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Adobe-Identity-UCS def',
    '/CMapType 2 def',
    '1 begincodespacerange',
    '<21> <FE>',
    'endcodespacerange',
    ...chunks,
    'endcmap',
    'CMapName currentdict /CMap defineresource pop',
    'end',
    'end',
  ].join('\n');
}

export interface PdfOutlineSpec {
  title: string;
  /** 1-indexed 頁碼 */
  pageNumber: number;
  children?: PdfOutlineSpec[];
}

export interface PdfBuildOptions {
  outlines?: PdfOutlineSpec[];
}

/**
 * 根據頁面與繪字指令產生完整合法的 PDF 1.4 ArrayBuffer。
 */
export function buildPdfBytes(pages: PdfPageSpec[], options?: PdfBuildOptions): ArrayBuffer {
  const charToCid = new Map<string, number>();
  // 使用可見字元碼 0x21..0xFE（避開控制字元 0x00..0x20）供 Type1 + ToUnicode CMap 精準映射
  let nextCid = 0x21;

  const isCjkFont = (f: PdfTextDrawOp['font']) =>
    f === 'cjk' || f === 'cjk-bold' || f === 'cjk-serif';

  for (const page of pages) {
    for (const op of page.ops) {
      if (isCjkFont(op.font)) {
        for (const ch of op.text) {
          if (!charToCid.has(ch)) {
            charToCid.set(ch, nextCid++);
          }
        }
      }
    }
  }

  const objects: string[] = [];
  const addObj = (body: string): number => {
    objects.push(body);
    return objects.length;
  };

  // 預留 obj 1 (Catalog) 與 obj 2 (Pages)
  const catalogId = addObj('');
  const pagesId = addObj('');
  const hasStructTree = pages.some((page) => page.ops.some((op) => op.structRole));
  // StructTreeRoot 先預留物件編號（StructElem 需引用它為 /P），內容最後填入
  const structRootId = hasStructTree ? addObj('') : 0;

  // 字型物件
  const f1Id = addObj(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'
  );
  const f2Id = addObj(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'
  );

  let f3Id = 0;
  let f4Id = 0;
  let f5Id = 0;
  if (charToCid.size > 0) {
    const cmapContent = buildCjkToUnicodeCmap(charToCid);
    const cmapId = addObj(
      `<< /Length ${cmapContent.length} >>\nstream\n${cmapContent}\nendstream`
    );
    const firstChar = 0x21;
    const lastChar = firstChar + charToCid.size - 1;
    const widths = Array.from({ length: charToCid.size }, () => '1000').join(' ');
    const makeCjkFont = (baseFont: string) =>
      addObj(
        `<< /Type /Font /Subtype /Type1 /BaseFont /${baseFont} /Encoding /WinAnsiEncoding /FirstChar ${firstChar} /LastChar ${lastChar} /Widths [ ${widths} ] /ToUnicode ${cmapId} 0 R >>`
      );
    f3Id = makeCjkFont('Helvetica');
    f4Id = makeCjkFont('Helvetica-Bold');
    f5Id = makeCjkFont('Times-Roman');
  }

  const fontDict = f3Id
    ? `<< /F1 ${f1Id} 0 R /F2 ${f2Id} 0 R /F3 ${f3Id} 0 R /F4 ${f4Id} 0 R /F5 ${f5Id} 0 R >>`
    : `<< /F1 ${f1Id} 0 R /F2 ${f2Id} 0 R >>`;

  const pageIds: number[] = [];

  const structElemsByPage: { role: string; mcid: number }[][] = [];
  for (let pageIdx = 0; pageIdx < pages.length; pageIdx++) {
    const page = pages[pageIdx];
    const w = page.width ?? 612;
    const h = page.height ?? 792;
    const cmds: string[] = [];

    const pageStructElems: { role: string; mcid: number }[] = [];
    const pageHasFill = page.ops.some((op) => op.fillRgb);
    for (const op of page.ops) {
      const [a, b, c, d] = op.matrix ?? [1, 0, 0, 1];
      const fontKey =
        op.font === 'cjk-bold'
          ? '/F4'
          : op.font === 'cjk-serif'
            ? '/F5'
            : op.font === 'cjk'
              ? '/F3'
              : op.font === 'bold'
                ? '/F2'
                : '/F1';
      const trPrefix = op.fakeBold ? '2 Tr ' : '0 Tr ';

      let drawCmd: string;
      if (isCjkFont(op.font)) {
        const hex = Array.from(op.text)
          .map((ch) => toHex2(charToCid.get(ch)!))
          .join('');
        drawCmd = `BT ${trPrefix}${fontKey} ${op.fontSize} Tf ${a} ${b} ${c} ${d} ${op.x} ${op.y} Tm <${hex}> Tj ET`;
      } else {
        drawCmd = `BT ${trPrefix}${fontKey} ${op.fontSize} Tf ${a} ${b} ${c} ${d} ${op.x} ${op.y} Tm (${escapePdfLiteral(op.text)}) Tj ET`;
      }
      if (pageHasFill) {
        const [fr, fg, fb] = op.fillRgb ?? [0, 0, 0];
        drawCmd = `${fr} ${fg} ${fb} rg ${drawCmd}`;
      }
      if (op.structRole) {
        const mcid = pageStructElems.length;
        pageStructElems.push({ role: op.structRole, mcid });
        drawCmd = `/${op.structRole} <</MCID ${mcid}>> BDC ${drawCmd} EMC`;
      }
      cmds.push(drawCmd);
    }

    for (const r of page.clipRects ?? []) {
      cmds.push(`q ${r.x} ${r.y} ${r.w} ${r.h} re W* n Q`);
    }

    for (const ln of page.lines ?? []) {
      cmds.push(`${ln.x1} ${ln.y1} m ${ln.x2} ${ln.y2} l S`);
    }

    for (const rr of page.roundedRects ?? []) {
      const { x, y, w: rw, h: rh, r } = rr;
      const k = r * 0.5523;
      const path = [
        `${x + r} ${y} m`,
        `${x + rw - r} ${y} l`,
        `${x + rw - r + k} ${y} ${x + rw} ${y + r - k} ${x + rw} ${y + r} c`,
        `${x + rw} ${y + rh - r} l`,
        `${x + rw} ${y + rh - r + k} ${x + rw - r + k} ${y + rh} ${x + rw - r} ${y + rh} c`,
        `${x + r} ${y + rh} l`,
        `${x + r - k} ${y + rh} ${x} ${y + rh - r + k} ${x} ${y + rh - r} c`,
        `${x} ${y + r} l`,
        `${x} ${y + r - k} ${x + r - k} ${y} ${x + r} ${y} c`,
        'h',
      ].join(' ');
      if (rr.fillRgb) {
        const [fr, fg, fb] = rr.fillRgb;
        cmds.push(`q ${fr} ${fg} ${fb} rg ${path} f Q`);
      }
      cmds.push(`${path} S`);
    }

    if (page.transform) {
      cmds.unshift(`${page.transform.join(' ')} cm`);
    }
    const stream = cmds.join('\n');
    const contentId = addObj(
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`
    );
    const structParents = hasStructTree ? ` /StructParents ${pageIdx}` : '';
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [ 0 0 ${w} ${h} ] /Resources << /Font ${fontDict} >> /Contents ${contentId} 0 R${structParents} >>`
    );
    pageIds.push(pageId);
    structElemsByPage.push(pageStructElems);
  }

  let outlinesId = 0;
  if (options?.outlines && options.outlines.length > 0) {
    outlinesId = addObj('');
    const writeOutlineList = (items: PdfOutlineSpec[], parentId: number): { first: number; last: number; count: number } => {
      const ids = items.map(() => addObj(''));
      let totalCount = items.length;
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const pageIdx = Math.max(0, Math.min(pageIds.length - 1, item.pageNumber - 1));
        const parts = [
          `/Title (${escapePdfLiteral(item.title)})`,
          `/Parent ${parentId} 0 R`,
          `/Dest [ ${pageIds[pageIdx]} 0 R /Fit ]`,
        ];
        if (i > 0) parts.push(`/Prev ${ids[i - 1]} 0 R`);
        if (i < items.length - 1) parts.push(`/Next ${ids[i + 1]} 0 R`);
        if (item.children && item.children.length > 0) {
          const childInfo = writeOutlineList(item.children, ids[i]);
          parts.push(`/First ${childInfo.first} 0 R`, `/Last ${childInfo.last} 0 R`, `/Count ${childInfo.count}`);
          totalCount += childInfo.count;
        }
        objects[ids[i] - 1] = `<< ${parts.join(' ')} >>`;
      }
      return { first: ids[0], last: ids[ids.length - 1], count: totalCount };
    };
    const rootInfo = writeOutlineList(options.outlines, outlinesId);
    objects[outlinesId - 1] =
      `<< /Type /Outlines /First ${rootInfo.first} 0 R /Last ${rootInfo.last} 0 R /Count ${rootInfo.count} >>`;
  }

  if (hasStructTree) {
    const allElemIds: number[] = [];
    const parentTreeNums: string[] = [];
    structElemsByPage.forEach((elems, pageIdx) => {
      const elemIds = elems.map((elem) => {
        const id = addObj(
          `<< /Type /StructElem /S /${elem.role} /P ${structRootId} 0 R /Pg ${pageIds[pageIdx]} 0 R /K ${elem.mcid} >>`
        );
        allElemIds.push(id);
        return id;
      });
      parentTreeNums.push(`${pageIdx} [ ${elemIds.map((id) => `${id} 0 R`).join(' ')} ]`);
    });
    objects[structRootId - 1] =
      `<< /Type /StructTreeRoot /K [ ${allElemIds.map((id) => `${id} 0 R`).join(' ')} ] ` +
      `/ParentTree << /Nums [ ${parentTreeNums.join(' ')} ] >> /ParentTreeNextKey ${pages.length} >>`;
  }

  const catalogExtras = [
    outlinesId ? `/Outlines ${outlinesId} 0 R` : '',
    hasStructTree ? `/MarkInfo << /Marked true >> /StructTreeRoot ${structRootId} 0 R` : '',
  ]
    .filter(Boolean)
    .join(' ');
  objects[catalogId - 1] =
    `<< /Type /Catalog /Pages ${pagesId} 0 R${catalogExtras ? ` ${catalogExtras}` : ''} >>`;
  objects[pagesId - 1] =
    `<< /Type /Pages /Kids [ ${pageIds.map((id) => `${id} 0 R`).join(' ')} ] /Count ${pageIds.length} >>`;

  // 組合完整 PDF 位元組與精準 xref 位移表
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [0];
  let byteOffset = 0;

  const pushStr = (s: string) => {
    const bytes = encoder.encode(s);
    chunks.push(bytes);
    byteOffset += bytes.byteLength;
  };

  pushStr('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  for (let i = 0; i < objects.length; i++) {
    offsets.push(byteOffset);
    pushStr(`${i + 1} 0 obj\n${objects[i]}\nendobj\n`);
  }

  const xrefOffset = byteOffset;
  pushStr(`xref\n0 ${objects.length + 1}\n`);
  pushStr('0000000000 65535 f \n');
  for (let i = 1; i <= objects.length; i++) {
    pushStr(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  pushStr(
    `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  );

  const output = new Uint8Array(byteOffset);
  let pos = 0;
  for (const chunk of chunks) {
    output.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return output.buffer;
}
