// CSV reader for report files: UTF-8 with or without BOM, quoted fields holding delimiters, line breaks and doubled quotes.

/** Rows of cells. A quote only opens a quoted field at the start of a cell; elsewhere it is plain text. */
export function parseCsv(text, delimiter = ',') {
  const rows = [];
  let row = [], field = '', quoted = false;
  text = String(text ?? '').replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') { field += '"'; i++; }
      else quoted = false;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === delimiter) { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

/** The delimiter a header line uses: comma, semicolon (Excel in Europe) or tab, whichever appears most outside quotes. */
export function sniffDelimiter(text, headerRow = 1) {
  const line = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/)[headerRow - 1] ?? '';
  const bare = line.replace(/"[^"]*"/g, '');
  return [',', ';', '\t'].map(d => [d, bare.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
}

/** One CSV line from cells; Excel-safe: cells that start like a formula are prefixed with a quote. */
export const csvLine = cells => cells.map(v => {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}).join(',');
