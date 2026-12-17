// Small line-based syntax highlighter (no libraries). Works line by line with a carried
// state, so it can colour numbered file views and diffs as well as whole code blocks.
(function () {
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const W = s => new Set(s.split(/\s+/).filter(Boolean));
  const C_KW = 'if else for while do switch case default break continue return goto sizeof typedef struct union enum static const extern volatile register inline';
  const L = {
    py: { kw: W('def class return if elif else for while in not and or is import from as with try except finally raise pass break continue lambda yield global nonlocal async await assert del match case'), con: W('True False None self cls'), lc: ['#'], str: ['"', "'"], tri: ['"""', "'''"], deco: '@', builtins: W('print len range open str int float list dict set tuple isinstance super type enumerate zip map filter sorted any all min max sum abs repr') },
    js: { kw: W('const let var function return if else for while do switch case default break continue new delete typeof instanceof in of try catch finally throw class extends super import export from as async await yield static get set this void debugger with'), con: W('true false null undefined NaN Infinity'), lc: ['//'], bc: ['/*', '*/'], str: ['"', "'"], ml: '`', builtins: W('console document window Math JSON Object Array String Number Promise Set Map fetch') },
    ts: { kw: W('const let var function return if else for while do switch case default break continue new delete typeof instanceof in of try catch finally throw class extends super import export from as async await yield static get set this void interface type implements enum namespace declare readonly private public protected abstract keyof infer is satisfies'), con: W('true false null undefined'), lc: ['//'], bc: ['/*', '*/'], str: ['"', "'"], ml: '`' },
    sh: { kw: W('if then else elif fi for in do done while until case esac function return local export readonly declare set unset shift exit break continue source alias eval exec trap'), con: W('true false'), lc: ['#'], str: ['"', "'"], sh: true, builtins: W('echo cd ls cat grep sed awk find sudo printf test read mkdir rm cp mv chmod curl git uv python3 node npm pacman yay systemctl nmcli adb') },
    lua: { kw: W('local function return if then else elseif end for in do while repeat until break and or not goto'), con: W('true false nil self'), lc: ['--'], bc: ['--[[', ']]'], str: ['"', "'"], builtins: W('vim print require pairs ipairs type tostring tonumber table string math hl') },
    rs: { kw: W('fn let mut const static if else match for while loop in return break continue struct enum impl trait pub use mod crate super self Self as where move ref async await dyn unsafe type extern'), con: W('true false None Some Ok Err'), lc: ['//'], bc: ['/*', '*/'], str: ['"'] },
    go: { kw: W('func var const type struct interface map chan go defer return if else for range switch case default break continue package import select fallthrough goto'), con: W('true false nil iota'), lc: ['//'], bc: ['/*', '*/'], str: ['"', "'"], ml: '`' },
    c: { kw: W(C_KW + ' auto signed unsigned void char short int long float double bool class public private protected virtual template typename namespace using new delete this nullptr constexpr override'), con: W('true false NULL nullptr'), lc: ['//'], bc: ['/*', '*/'], str: ['"', "'"], pre: '#' },
    java: { kw: W('class interface extends implements public private protected static final abstract new return if else for while do switch case default break continue try catch finally throw throws import package void int long double float boolean char byte short this super var record'), con: W('true false null'), lc: ['//'], bc: ['/*', '*/'], str: ['"', "'"] },
    css: { css: true, lc: [], bc: ['/*', '*/'], str: ['"', "'"], kw: W('important media import supports keyframes font-face root'), con: W('none auto inherit initial unset') },
    json: { json: true, lc: [], str: ['"'], kw: W(''), con: W('true false null') },
    yaml: { keys: true, lc: ['#'], str: ['"', "'"], kw: W(''), con: W('true false null yes no on off') },
    toml: { keys: true, lc: ['#'], str: ['"', "'"], tri: ['"""', "'''"], kw: W(''), con: W('true false') },
    typ: { typ: true, lc: ['//'], bc: ['/*', '*/'], str: ['"'], kw: W('let set show import include if else for while return in not and or none auto context'), con: W('true false none auto') },
    sql: { kw: W('select from where and or not insert into values update set delete create table index view drop alter add join left right inner outer on as group by order having limit offset distinct union all case when then else end primary key foreign references null is in like between exists begin commit'), con: W('true false null'), lc: ['--'], bc: ['/*', '*/'], str: ["'", '"'], nocase: true },
    html: { html: true },
    md: { md: true },
    diff: { diff: true },
  };
  const ALIAS = { python: 'py', py: 'py', pyi: 'py', javascript: 'js', js: 'js', mjs: 'js', cjs: 'js', jsx: 'js', typescript: 'ts', ts: 'ts', tsx: 'ts', bash: 'sh', sh: 'sh', zsh: 'sh', shell: 'sh', console: 'sh', fish: 'sh', lua: 'lua', rust: 'rs', rs: 'rs', go: 'go', c: 'c', h: 'c', cpp: 'c', cc: 'c', hpp: 'c', 'c++': 'c', cs: 'java', java: 'java', kt: 'java', css: 'css', scss: 'css', json: 'json', jsonl: 'json', webmanifest: 'json', yaml: 'yaml', yml: 'yaml', toml: 'toml', ini: 'toml', conf: 'toml', desktop: 'toml', typ: 'typ', typst: 'typ', sql: 'sql', html: 'html', htm: 'html', xml: 'html', svg: 'html', vue: 'html', md: 'md', markdown: 'md', diff: 'diff', patch: 'diff' };
  const SPECIAL = { 'Makefile': 'sh', 'PKGBUILD': 'sh', '.zshrc': 'sh', '.bashrc': 'sh', 'Dockerfile': 'sh', 'CLAUDE.md': 'md' };
  function langFor(nameOrLang) {
    if (!nameOrLang) return null;
    const n = String(nameOrLang).trim();
    const baseName = n.split('/').pop();
    if (SPECIAL[baseName]) return SPECIAL[baseName];
    const low = n.toLowerCase();
    if (ALIAS[low]) return ALIAS[low];
    const ext = baseName.includes('.') ? baseName.split('.').pop().toLowerCase() : '';
    return ALIAS[ext] || null;
  }
  const sp = (c, t) => t ? `<span class="t-${c}">${esc(t)}</span>` : '';
  const NUM = /^(0x[\da-f_]+|0b[01_]+|\d[\d_]*(\.\d+)?(e[+-]?\d+)?|\.\d+)\b/i;

  // one line → html; st carries open block comments / multi-line strings
  function line(src, lang, st = {}) {
    const g = L[lang];
    if (!g) return { html: esc(src), st };
    if (g.diff) return { html: sp(src[0] === '+' ? 'str' : src[0] === '-' ? 'kw' : src[0] === '@' ? 'fn' : 'com', src) || '', st };
    if (g.md) return { html: mdLine(src, st), st };
    if (g.html) return { html: htmlLine(src, st), st };
    let out = '', i = 0;
    const n = src.length;
    if (st.end) { // still inside a block comment / string from earlier lines
      const j = src.indexOf(st.end);
      if (j < 0) return { html: sp(st.cls, src), st };
      out += sp(st.cls, src.slice(0, j + st.end.length)); i = j + st.end.length; st = {};
    }
    if (g.typ && /^\s*=+\s/.test(src)) return { html: sp('kw', src), st };
    if (g.pre && /^\s*#/.test(src)) return { html: sp('meta', src), st };
    if (g.keys) { const m = src.match(/^(\s*)([\w.-]+|"[^"]*")(\s*[:=])/); if (m && !src.trimStart().startsWith('#')) { out += esc(m[1]) + sp('attr', m[2]) + esc(m[3]); i = m[0].length; } }
    let prevSig = '';
    while (i < n) {
      const rest = src.slice(i);
      const ch = src[i];
      // comments
      if (g.lc && g.lc.some(c => rest.startsWith(c)) && !(g.sh && ch === '#' && i > 0 && /\S/.test(src[i - 1]))) { out += sp('com', rest); break; }
      if (g.bc && rest.startsWith(g.bc[0])) {
        const j = src.indexOf(g.bc[1], i + g.bc[0].length);
        if (j < 0) { out += sp('com', rest); st = { end: g.bc[1], cls: 'com' }; break; }
        out += sp('com', src.slice(i, j + g.bc[1].length)); i = j + g.bc[1].length; continue;
      }
      // strings
      const tri = g.tri && g.tri.find(q => rest.startsWith(q));
      if (tri) {
        const j = src.indexOf(tri, i + 3);
        if (j < 0) { out += sp('str', rest); st = { end: tri, cls: 'str' }; break; }
        out += sp('str', src.slice(i, j + 3)); i = j + 3; continue;
      }
      if ((g.str && g.str.includes(ch)) || (g.ml && ch === g.ml)) {
        let j = i + 1;
        while (j < n && src[j] !== ch) { if (src[j] === '\\' && ch !== "'" || (src[j] === '\\' && !g.sh)) j++; j++; }
        if (j >= n && g.ml === ch) { out += sp('str', rest); st = { end: ch, cls: 'str' }; break; }
        const s = src.slice(i, j + 1);
        const isKey = (g.json || g.css) && /^\s*:/.test(src.slice(j + 1));
        out += sp(isKey ? 'attr' : 'str', s); i = j + 1; prevSig = 'x'; continue;
      }
      // numbers
      if (/[\d.]/.test(ch) && !/[\w$]/.test(src[i - 1] || '')) {
        const m = rest.match(NUM);
        if (m) { out += sp('num', m[0]); i += m[0].length; prevSig = 'x'; continue; }
      }
      // shell variables, flags
      if (g.sh && ch === '$') { const m = rest.match(/^\$(\{[^}]*\}|\(|[\w@#?*!$-]+)/); if (m) { out += sp('var', m[0]); i += m[0].length; continue; } }
      if (g.sh && ch === '-' && /\s/.test(src[i - 1] || ' ')) { const m = rest.match(/^--?[\w-]+/); if (m) { out += sp('attr', m[0]); i += m[0].length; continue; } }
      // decorators / typst #calls / css specials
      if ((g.deco && ch === '@') || (g.typ && ch === '#')) { const m = rest.match(/^[@#][\w.-]+/); if (m) { out += sp(g.typ ? (g.kw.has(m[0].slice(1)) ? 'kw' : 'fn') : 'meta', m[0]); i += m[0].length; continue; } }
      if (g.typ && ch === '$') { const j = src.indexOf('$', i + 1); const s = j < 0 ? rest : src.slice(i, j + 1); out += sp('num', s); i += s.length; continue; }
      if (g.css && ch === '#') { const m = rest.match(/^#[\da-f]{3,8}\b/i); if (m) { out += sp('num', m[0]); i += m[0].length; continue; } }
      if (g.css && ch === '-' && rest.startsWith('--')) { const m = rest.match(/^--[\w-]+/); out += sp('var', m[0]); i += m[0].length; continue; }
      // words
      const m = rest.match(/^[A-Za-z_$][\w$-]*/);
      if (m) {
        let w = m[0];
        if (!g.css && !g.sh && !g.typ) w = w.replace(/-.*$/, '');
        const lw = g.nocase ? w.toLowerCase() : w;
        const after = src.slice(i + w.length);
        let cls = '';
        if (g.typ) { // typst prose: only name: args and calls are code; keywords count only after #
          cls = /^\s*:/.test(after) && /[(,]\s*$/.test(src.slice(0, i)) ? 'attr' : /^\(/.test(after) ? 'fn' : '';
          out += cls ? sp(cls, w) : esc(w); i += w.length; continue;
        }
        if (g.kw.has(lw)) cls = 'kw';
        else if (g.con && g.con.has(lw)) cls = 'con';
        else if (g.css && /^\s*:/.test(after) && !/^\s*:\s*[\w-]+\s*[({]/.test(after)) cls = 'attr';
        else if (/^\s*\(/.test(after) || (g.sh && prevSig === '')) cls = 'fn';
        else if (g.builtins && g.builtins.has(w)) cls = 'fn';
        else if (/^[A-Z][a-z0-9]+[A-Z]?\w*$/.test(w) && !g.sh) cls = 'ty';
        else if (/^[A-Z][A-Z0-9_]{2,}$/.test(w)) cls = 'con';
        else if (src[i - 1] === '.') cls = 'prop';
        out += cls ? sp(cls, w) : esc(w);
        i += w.length; prevSig = 'x';
        continue;
      }
      if (g.sh && /[|;&]/.test(ch)) prevSig = '';
      out += /[=+\-*/%<>!&|^~?:]/.test(ch) ? sp('op', ch) : esc(ch);
      i++;
    }
    return { html: out, st };
  }
  function mdLine(s, st) {
    if (st.fence) { if (/^\s*(```|~~~)/.test(s)) st.fence = false; return sp('str', s); }
    if (/^\s*(```|~~~)/.test(s)) { st.fence = true; return sp('str', s); }
    if (/^#{1,6}\s/.test(s)) return sp('kw', s);
    if (/^---\s*$/.test(s)) return sp('com', s);
    let h = esc(s);
    h = h.replace(/^(\s*)([-*+]|\d+\.)(\s)/, '$1<span class="t-op">$2</span>$3');
    h = h.replace(/^(\s*)([\w-]+)(:)(\s)/, '$1<span class="t-attr">$2</span>$3$4');
    h = h.replace(/`[^`]+`/g, m => `<span class="t-str">${m}</span>`);
    h = h.replace(/\*\*[^*]+\*\*/g, m => `<span class="t-fn">${m}</span>`);
    h = h.replace(/\[[^\]]+\]\([^)]+\)/g, m => `<span class="t-ty">${m}</span>`);
    return h;
  }
  function htmlLine(s, st) {
    if (st.c) { const j = s.indexOf('-->'); if (j < 0) return sp('com', s); st.c = false; return sp('com', s.slice(0, j + 3)) + htmlLine(s.slice(j + 3), st); }
    let out = '', i = 0;
    while (i < s.length) {
      if (s.startsWith('<!--', i)) { const j = s.indexOf('-->', i); if (j < 0) { st.c = true; return out + sp('com', s.slice(i)); } out += sp('com', s.slice(i, j + 3)); i = j + 3; continue; }
      if (s[i] === '<') {
        const m = s.slice(i).match(/^<\/?[\w:-]+/);
        if (m) {
          out += sp('tag', m[0]); i += m[0].length;
          while (i < s.length && s[i] !== '>') {
            const a = s.slice(i).match(/^(\s+)([\w:@.-]+)(=?)("[^"]*"|'[^']*'|[^\s>]*)?/);
            if (a && a[0].length) { out += esc(a[1]) + sp('attr', a[2]) + esc(a[3] || '') + sp('str', a[4] || ''); i += a[0].length; }
            else { out += esc(s[i]); i++; }
          }
          if (s[i] === '>') { out += sp('tag', '>'); i++; }
          continue;
        }
      }
      out += esc(s[i]); i++;
    }
    return out;
  }
  function block(code, lang) {
    const lg = langFor(lang);
    if (!lg) return esc(code);
    let st = {};
    return code.split('\n').map(l => { const r = line(l, lg, st); st = r.st; return r.html; }).join('\n');
  }
  window.HL = { langFor, line, block, esc };
})();
