/** Nick's chat text as HTML: bold, `code` and tables. Everything is escaped first, so only these tags can appear. */
const esc = (s: string) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' } as any)[c]);
const inline = (s: string) => s.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<span class="tc">$1</span>');

const cells = (row: string) => row.trim().replace(/^\|/, '').replace(/(^|[^\\])\|$/, '$1').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
const isRow = (l?: string) => !!l && /(?<!\\)\|/.test(l);
const isRule = (l?: string) => isRow(l) && cells(l!).every((c) => /^:?-+:?$/.test(c));

function table(head: string[], rows: string[][]) {
  const n = Math.max(head.length, ...rows.map((r) => r.length));
  const tr = (r: string[], tag: string) => `<tr>${Array.from({ length: n }, (_, i) => `<${tag}>${inline(r[i] || '')}</${tag}>`).join('')}</tr>`;
  return `<div class="mdt"><table>${head.some(Boolean) ? `<thead>${tr(head, 'th')}</thead>` : ''}<tbody>${rows.map((r) => tr(r, 'td')).join('')}</tbody></table></div>`;
}

export function md(s: string) {
  const lines = esc(s).split('\n'); let out = ''; let text: string[] = [];
  // the chat keeps line breaks as written, so the blank lines around a table go: the table has its own margins
  const flush = (beforeTable: boolean) => { let t = text.join('\n'); if (out) t = t.replace(/^\n+/, ''); if (beforeTable) t = t.replace(/\n+$/, ''); out += inline(t); text = []; };
  for (let i = 0; i < lines.length; i++) {
    if (!(isRow(lines[i]) && isRule(lines[i + 1]))) { text.push(lines[i]); continue; }
    flush(true);
    const head = cells(lines[i]); const rows: string[][] = [];
    for (i += 2; isRow(lines[i]); i++) rows.push(cells(lines[i]));
    i--; out += table(head, rows);
  }
  flush(false);
  return out;
}
