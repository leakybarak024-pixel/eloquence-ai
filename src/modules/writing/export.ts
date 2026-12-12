import { AlignmentType, Document, ExternalHyperlink, HeadingLevel, LevelFormat, Packer, Paragraph, Table, TableCell, TableRow, TextRun, WidthType } from "docx";
import { marked, type Token, type Tokens } from "marked";

const decode = (s: string) =>
  s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e as "amp"]);

type Style = { bold?: boolean; italics?: boolean; strike?: boolean };

function inline(tokens: Token[] = [], style: Style = {}): (TextRun | ExternalHyperlink)[] {
  return tokens.flatMap((t: any): (TextRun | ExternalHyperlink)[] => {
    if (t.type === "strong") return inline(t.tokens, { ...style, bold: true });
    if (t.type === "em") return inline(t.tokens, { ...style, italics: true });
    if (t.type === "del") return inline(t.tokens, { ...style, strike: true });
    if (t.type === "br") return [new TextRun({ break: 1 })];
    if (t.type === "link" && /^(https?:|mailto:)/i.test(t.href)) {
      return [new ExternalHyperlink({ link: t.href, children: [new TextRun({ text: decode(t.text), style: "Hyperlink" })] })];
    }
    if (t.tokens) return inline(t.tokens, style);
    return [new TextRun({ text: decode(t.text ?? t.raw ?? ""), ...style, ...(t.type === "codespan" ? { font: "Consolas" } : {}) })];
  });
}

const HEADINGS = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3, HeadingLevel.HEADING_4, HeadingLevel.HEADING_5, HeadingLevel.HEADING_6];

function blocks(tokens: Token[], depth = 0): (Paragraph | Table)[] {
  return tokens.flatMap((t: any): (Paragraph | Table)[] => {
    switch (t.type) {
      case "heading": return [new Paragraph({ heading: HEADINGS[t.depth - 1], children: inline(t.tokens) })];
      case "paragraph": case "text": return [new Paragraph({ children: inline(t.tokens ?? [t]), spacing: { after: 160 } })];
      case "code": return t.text.split("\n").map((line: string) => new Paragraph({ children: [new TextRun({ text: line, font: "Consolas" })] }));
      case "blockquote": return t.tokens.map((c: any) => new Paragraph({ children: inline(c.tokens), indent: { left: 720 } }));
      case "list": return (t as Tokens.List).items.flatMap((item) => {
        const [first, ...rest] = item.tokens.filter((c) => c.type !== "space" && c.type !== "checkbox") as any[];
        const list = t.ordered ? { numbering: { reference: "ordered", level: depth } } : { bullet: { level: depth } };
        return [new Paragraph({ children: inline(first?.tokens ?? []), ...list }), ...blocks(rest, depth + 1)];
      });
      case "table": {
        const row = (cells: any[], header: boolean) =>
          new TableRow({ tableHeader: header, children: cells.map((c) => new TableCell({ children: [new Paragraph({ children: inline(c.tokens, { bold: header }) })] })) });
        return [new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows: [row(t.header, true), ...t.rows.map((r: any[]) => row(r, false))] })];
      }
      default: return [];
    }
  });
}

export function toDocx(title: string, markdown: string) {
  const doc = new Document({
    title,
    numbering: {
      config: [{ reference: "ordered", levels: [0, 1, 2, 3, 4].map((level) => ({ level, format: LevelFormat.DECIMAL, text: `%${level + 1}.`, alignment: AlignmentType.START, style: { paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } } } })) }],
    },
    sections: [{ children: [new Paragraph({ heading: HeadingLevel.TITLE, text: title }), ...blocks(marked.lexer(markdown))] }],
  });
  return Packer.toBuffer(doc);
}
