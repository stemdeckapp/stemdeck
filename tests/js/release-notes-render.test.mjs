// The update dialog's release notes renderer (#1297): the real 0.22.3 notes,
// an older note shape, and hostile input.
import { readFileSync } from 'node:fs';
import { renderReleaseNotes } from '../../static/js/releaseNotes.js';

let passed = 0;
let failed = 0;
function check(name, condition, detail = '') {
  if (condition) { passed++; console.log(`PASS  ${name}`); }
  else { failed++; console.log(`FAIL  ${name}${detail ? `  -- ${detail}` : ''}`); }
}

// Every tag the renderer may emit, and the attributes each may carry. Anything
// else in the output means escaping failed somewhere.
const ALLOWED = {
  p: ['class'], h4: [], ul: [], ol: ['start'], li: [], blockquote: [], pre: [], code: [],
  strong: [], a: ['href', 'target', 'rel'], img: ['class', 'src', 'alt', 'referrerpolicy'], hr: [],
  div: ['class'], table: [], thead: [], tbody: [], tr: [], th: [], td: [],
};
function strayMarkup(html) {
  const problems = [];
  for (const [, name, attrs] of html.matchAll(/<\/?([a-zA-Z0-9]+)([^>]*)>/g)) {
    const allowed = ALLOWED[name.toLowerCase()];
    if (!allowed) { problems.push(`tag <${name}>`); continue; }
    for (const [, attr] of attrs.matchAll(/\s([^\s=]+)="[^"]*"/g)) {
      if (!allowed.includes(attr)) problems.push(`<${name} ${attr}>`);
    }
    // Whatever is left after the quoted attributes must be nothing.
    const rest = attrs.replace(/\s[^\s=]+="[^"]*"/g, '').trim();
    if (rest) problems.push(`<${name}> leftover "${rest}"`);
  }
  return problems;
}

// --- The real 0.22.3 notes --------------------------------------------------
const notes = readFileSync(new URL('./fixtures/release-0.22.3.md', import.meta.url), 'utf8');
const html = renderReleaseNotes(notes);
const tables = [...html.matchAll(/<table>([\s\S]*?)<\/table>/g)].map((m) => m[1]);
const download = tables[0] ?? '';
const bodyRows = (table) => (/<tbody>([\s\S]*?)<\/tbody>/.exec(table)?.[1].match(/<tr>/g) ?? []).length;

check('0.22.3: the download table is a <table>', download.includes('<th>Your setup</th><th>Download</th>'), download.slice(0, 120));
check('0.22.3: the download table has 7 body rows', bodyRows(download) === 7, String(bodyRows(download)));
check('0.22.3: the table sits in the scrolling wrapper', html.includes('<div class="release-table"><table>'));
const nvidiaRow = /<tr><td><strong>Windows<\/strong>, NVIDIA GPU<\/td>.*?<\/tr>/.exec(download)?.[0] ?? '';
check('0.22.3: the Windows NVIDIA link wraps the file name in <code>', nvidiaRow.includes(
  '<a href="https://github.com/stemdeckapp/stemdeck/releases/download/v0.22.3/StemDeck-Windows-x64.NVIDIA.zip" target="_blank" rel="noopener noreferrer"><code>StemDeck-Windows-x64.NVIDIA.zip</code></a>'), nvidiaRow);
check('0.22.3: no literal ](# from the index', !html.includes('](#'));
check('0.22.3: no literal |---|', !html.includes('|---|'));
check('0.22.3: no literal pipe-delimited row left', !/\|\s*\*\*Windows/.test(html));
check('0.22.3: the index is a numbered list', /<ol>\n<li>Which file do I download\?/.test(html), html.slice(0, 200));
check('0.22.3: in-page links become plain text, not anchors', !/<a href="#/.test(html) && html.includes('<li>Which file do I download?'));
check('0.22.3: the index nests its sub-items in a <ul> inside the open <li>',
  /<li>What&#39;s new in 0\.22\.3\n<ul>\n<li>Fixes\n<\/li>\n<li>Unraid\n<\/li>\n<li>Known limits\n<\/li><\/ul>\n<\/li>/.test(html));
check('0.22.3: --- becomes <hr>', (html.match(/<hr>/g) ?? []).length === 2 && !/<p>---<\/p>/.test(html));
check('0.22.3: the Issues table has 2 body rows', bodyRows(tables[1] ?? '') === 2);
check('0.22.3: a priority badge is an img with its alt', (tables[1] ?? '').includes(
  '<td><img class="release-badge" src="https://img.shields.io/badge/Medium-B38600?style=flat-square" alt="Medium" referrerpolicy="no-referrer"></td>'));
check('0.22.3: no raw ![ badge syntax left', !html.includes('!['));
check('0.22.3: bold and inline code outside tables still render', html.includes('Pick <strong>one</strong>.') && html.includes('<code>-app</code>'));
check('0.22.3: only whitelisted markup', strayMarkup(html).length === 0, strayMarkup(html).join(', '));

// --- An older note shape (0.19.0 and 0.20.0): an admonition wrapping a fence --
const older = [
  '> [!IMPORTANT]',
  '> **macOS first launch (no code signing yet).** Clear the quarantine flag:',
  '> ```',
  '> xattr -dr com.apple.quarantine /Applications/StemDeck.app',
  '> ```',
  '',
  '---',
  '',
  '## Fixes',
  '- One fix with `code` and a [link](https://example.com/a?b=1&c=2).',
  '* Another fix.',
].join('\n');
const oldHtml = renderReleaseNotes(older);
check('older: the admonition opens a blockquote with its label',
  oldHtml.startsWith('<blockquote>\n<p class="release-callout">Important</p>'), oldHtml.slice(0, 80));
check('older: the fenced command stays inside the blockquote as <pre>',
  /<blockquote>[\s\S]*<pre><code>xattr -dr com\.apple\.quarantine \/Applications\/StemDeck\.app<\/code><\/pre>\n<\/blockquote>/.test(oldHtml));
check('older: heading, bullets, code and link render', oldHtml.includes('<h4>Fixes</h4>')
  && oldHtml.includes('<code>code</code>')
  && oldHtml.includes('<a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">link</a>')
  && (oldHtml.match(/<li>/g) ?? []).length === 2);
check('older: only whitelisted markup', strayMarkup(oldHtml).length === 0, strayMarkup(oldHtml).join(', '));

// --- Lists ------------------------------------------------------------------
const lists = renderReleaseNotes('3. three\n4. four\n\n- a\n  - a.1\n    - a.1.1\n- b\n1. n');
check('lists: a numbered list keeps its first number', lists.startsWith('<ol start="3">\n<li>three\n</li>\n<li>four\n</li></ol>'), lists);
check('lists: two levels of nesting close back to the outer list',
  lists.includes('<ul>\n<li>a\n<ul>\n<li>a.1\n<ul>\n<li>a.1.1\n</li></ul>\n</li></ul>\n</li>\n<li>b\n</li></ul>'), lists);
check('lists: a numbered item after bullets at the same depth starts an <ol>', lists.endsWith('<ol>\n<li>n\n</li></ol>'), lists);
check('lists: every opened list is closed', (lists.match(/<(ul|ol)[ >]/g) ?? []).length === (lists.match(/<\/(ul|ol)>/g) ?? []).length);

// --- Tables: ragged rows and escaped pipes ----------------------------------
const ragged = renderReleaseNotes('a | b\n--|--\n1 |\n2 | x \\| y | extra\nafter');
check('table: no leading pipe is still a table', ragged.includes('<thead><tr><th>a</th><th>b</th></tr></thead>'), ragged);
check('table: a short row is padded and a long one cut to the header width',
  ragged.includes('<tr><td>1</td><td></td></tr><tr><td>2</td><td>x | y</td></tr></tbody>'), ragged);
check('table: a line with no pipe ends the table', ragged.endsWith('</table></div>\n<p>after</p>'), ragged);
check('table: a pipe line with no rule under it is not a table', !renderReleaseNotes('a | b\nnot a rule').includes('<table>'));

// --- Hostile input ----------------------------------------------------------
const hostile = [
  '<script>alert(1)</script>',
  '<img src=x onerror=alert(1)>',
  '[click](javascript:alert(1))',
  '[data](data:text/html,<script>alert(1)</script>)',
  '![x" onerror="alert(1)](https://img.shields.io/badge/a)',
  '![tracker](https://evil.example/pixel.png)',
  '[`code`](https://ok.example/"onmouseover="alert(1))',
  '| <b>h</b> | [x](javascript:alert(1)) |',
  '|---|---|',
  '| <script>1</script> | <img src=x onerror=alert(1)> |',
  '1. <svg onload=alert(1)>',
  '  - <iframe src=javascript:alert(1)>',
].join('\n');
const bad = renderReleaseNotes(hostile);
check('hostile: no <script> tag', !/<script/i.test(bad), bad);
check('hostile: no javascript: or data: href', !/href="\s*(javascript|data):/i.test(bad), bad);
// Quoted attribute values are dropped first: an escaped `onerror=` inside an
// alt text is text, not an attribute.
const tagsOnly = (bad.match(/<[^>]*>/g) ?? []).map((tag) => tag.replace(/="[^"]*"/g, '=""'));
check('hostile: no event handler attribute inside a tag', !tagsOnly.some((tag) => /\son\w+=/i.test(tag)), tagsOnly.join(' '));
check('hostile: the only image is the shields.io badge', (bad.match(/<img /g) ?? []).length === 1
  && bad.includes('alt="x&quot; onerror=&quot;alert(1)"'), bad);
check('hostile: an image from another host shows its alt text only', bad.includes('tracker') && !bad.includes('evil.example'));
check('hostile: a quote in a link URL stays inside the href',
  bad.includes('<a href="https://ok.example/&quot;onmouseover=&quot;alert(1" target="_blank" rel="noopener noreferrer"><code>code</code></a>'), bad);
check('hostile: only whitelisted markup', strayMarkup(bad).length === 0, strayMarkup(bad).join(', '));

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
