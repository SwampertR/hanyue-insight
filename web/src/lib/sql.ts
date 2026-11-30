const KEYWORDS = new Set(
  (
    'select from where and or not in is null as on join left right inner outer full cross group by order having limit offset ' +
    'with case when then else end distinct union all between like asc desc interval insert update delete set values exists over partition'
  ).split(' '),
);

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Tiny, dependency-free SQL highlighter → HTML string (input is escaped token by token). */
export function highlightSql(sql: string): string {
  const re = /(--[^\n]*)|('(?:[^']|'')*')|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_][A-Za-z0-9_]*\b)(\s*\()?|(\s+)|([^\sA-Za-z0-9_']+)/g;
  let out = '';
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql))) {
    const [, comment, str, number, word, paren, space, other] = m;
    if (comment) out += `<span class="tk-c">${esc(comment)}</span>`;
    else if (str) out += `<span class="tk-s">${esc(str)}</span>`;
    else if (number) out += `<span class="tk-n">${number}</span>`;
    else if (word) {
      const lower = word.toLowerCase();
      if (KEYWORDS.has(lower)) out += `<span class="tk-k">${esc(word)}</span>`;
      else if (paren) out += `<span class="tk-f">${esc(word)}</span>`;
      else out += `<span class="tk-i">${esc(word)}</span>`;
      if (paren) out += esc(paren);
    } else if (space) out += space;
    else if (other) out += `<span class="tk-p">${esc(other)}</span>`;
  }
  return out;
}

export function tablesIn(sql: string): string[] {
  const found = new Set<string>();
  const re = /\b(?:from|join)\s+([A-Za-z_][\w.]*)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql))) found.add(m[1]);
  return [...found];
}
