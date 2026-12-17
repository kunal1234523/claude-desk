// Small markdown renderer for Claude's replies (no external libraries).
(function () {
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  function inline(s) {
    const codes = [];
    s = s.replace(/`([^`\n]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
    s = esc(s);
    s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, a, u) => `<img alt="${a}" src="${safeUrl(u)}">`);
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, u) => `<a href="${safeUrl(u)}" target="_blank" rel="noopener">${t}</a>`);
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/__([^_]+)__/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>').replace(/(^|[^_\w])_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>');
    s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (_, p, u) => `${p}<a href="${u}" target="_blank" rel="noopener">${u}</a>`);
    s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[+i])}</code>`);
    return s;
  }
  function safeUrl(u) {
    u = u.replace(/&amp;/g, '&');
    if (/^(https?:|mailto:|#|\/)/i.test(u)) return esc(u);
    return '#';
  }

  function render(src) {
    const lines = (src || '').replace(/\r\n/g, '\n').split('\n');
    let out = '', i = 0;
    const para = [];
    const flush = () => { if (para.length) { out += `<p>${inline(para.join('\n')).replace(/\n/g, '<br>')}</p>`; para.length = 0; } };
    while (i < lines.length) {
      const l = lines[i];
      let m;
      if ((m = l.match(/^(\s*)(```+|~~~+)\s*([\w+#.-]*)/))) {
        flush();
        const fence = m[2], lang = m[3] || '';
        const body = [];
        i++;
        while (i < lines.length && !lines[i].trim().startsWith(fence)) body.push(lines[i++]);
        i++;
        out += `<div class="code"><div class="code-h"><span>${esc(lang)}</span><button class="copy" data-copy>copy</button></div><pre><code>${window.HL && lang ? HL.block(body.join('\n'), lang) : esc(body.join('\n'))}</code></pre></div>`;
        continue;
      }
      if ((m = l.match(/^(#{1,6})\s+(.*)/))) { flush(); out += `<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`; i++; continue; }
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { flush(); out += '<hr>'; i++; continue; }
      if (/^\s*>/.test(l)) {
        flush();
        const q = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ''));
        out += `<blockquote>${render(q.join('\n'))}</blockquote>`;
        continue;
      }
      if (/^\s*\|.*\|\s*$/.test(l) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
        flush();
        const row = r => r.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
        const head = row(l);
        const al = row(lines[i + 1]).map(c => c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : '');
        i += 2;
        let t = '<div class="tbl"><table><thead><tr>' + head.map((h, k) => `<th style="text-align:${al[k] || 'left'}">${inline(h)}</th>`).join('') + '</tr></thead><tbody>';
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
          t += '<tr>' + row(lines[i++]).map((c, k) => `<td style="text-align:${al[k] || 'left'}">${inline(c)}</td>`).join('') + '</tr>';
        }
        out += t + '</tbody></table></div>';
        continue;
      }
      if ((m = l.match(/^(\s*)([-*+]|\d+[.)])\s+/))) {
        flush();
        const items = [];
        const ordered = /\d/.test(m[2]);
        const base = m[1].length;
        while (i < lines.length) {
          const mm = lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+(.*)/);
          if (mm && mm[1].length <= base + 1) { items.push([mm[3]]); i++; continue; }
          if (items.length && (/^\s{2,}\S/.test(lines[i]) || (lines[i].trim() === '' && i + 1 < lines.length && /^\s{2,}\S/.test(lines[i + 1])))) {
            items[items.length - 1].push(lines[i].slice(Math.min(base + 2, lines[i].length - lines[i].trimStart().length))); i++; continue;
          }
          break;
        }
        const tag = ordered ? 'ol' : 'ul';
        out += `<${tag}>` + items.map(it => {
          let first = it[0], rest = it.slice(1).join('\n');
          let box = '';
          const cb = first.match(/^\[([ xX])\]\s+(.*)/);
          if (cb) { box = `<input type="checkbox" disabled ${cb[1] !== ' ' ? 'checked' : ''}> `; first = cb[2]; }
          return `<li>${box}${inline(first)}${rest.trim() ? render(rest) : ''}</li>`;
        }).join('') + `</${tag}>`;
        continue;
      }
      if (l.trim() === '') { flush(); i++; continue; }
      para.push(l);
      i++;
    }
    flush();
    return out;
  }
  window.MD = { render, esc, inline };
})();
