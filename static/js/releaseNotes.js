// Release notes for the "New release available" dialog: a GitHub release body
// (markdown) rendered to HTML (#1297).
//
// The safety property: the whole body is HTML-escaped FIRST, so every `<`, `>`,
// `"`, `'` and `&` from the source is an entity before any markdown is read.
// The renderer then only ever adds tags from a fixed list (p, h4, ul, ol, li,
// blockquote, pre, code, strong, a, img, hr, div, table, thead, tbody, tr, th,
// td) with fixed attribute names. An attribute value is fixed text, a number,
// or a slice of the escaped text, so it cannot close the quote it sits in.
// Links are only made for http(s) URLs and images only for img.shields.io
// badges.
//
// No DOM access: catalog.js inserts the result, and the node tests run it as is.

export function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// One pass over the line, left to right, so a span claimed by one construct is
// never read again by another. That is what lets a link label hold inline code
// ([`file.zip`](https://...)) and keeps a link written inside a code span as
// literal text. Order of the alternatives matters only when two start at the
// same character: an image before a link (both have `[...](...)`).
//   1 image      ![alt](url)
//   2 link       [label](url); the label may hold an image, for a linked badge
//   3 code       `code`
//   4 bold       **text**
const INLINE = /!\[([^\]]*)\]\(([^\s)]+)\)|\[((?:!\[[^\]]*\]\([^\s)]+\)|[^\]])+)\]\(([^\s)]+)\)|`([^`]+)`|\*\*(.+?)\*\*/g;
const WEB_URL = /^https?:\/\//i;
// Badges are the only images: the Issues table marks each row's priority with
// one. Any other image shows its alt text, so a release body cannot make the
// dialog load an arbitrary remote file.
const BADGE_URL = /^https:\/\/img\.shields\.io\//i;

function renderImage(alt, url) {
  if (!BADGE_URL.test(url)) return alt;
  return `<img class="release-badge" src="${url}" alt="${alt}" referrerpolicy="no-referrer">`;
}

/**
 * A badge that cannot load (no network, shields.io down) shows its alt text as
 * plain text instead of a broken-image icon. Call right after inserting the
 * notes: the error event is queued, so it cannot fire before the listener.
 */
export function showBadgeTextOnError(root) {
  for (const img of root.querySelectorAll("img.release-badge")) {
    img.addEventListener("error", () => img.replaceWith(img.alt), { once: true });
  }
}

// `text` is already HTML-escaped. `inLink` stops a link label from making a
// second, nested anchor.
function renderInline(text, inLink = false) {
  return text.replace(INLINE, (match, imgAlt, imgUrl, label, url, code, bold) => {
    if (imgUrl !== undefined) return renderImage(imgAlt, imgUrl);
    if (url !== undefined) {
      const inner = renderInline(label, true);
      // An in-page link ([text](#anchor)) has nothing to scroll to inside the
      // dialog, so it would be a dead link: show its label as plain text. Any
      // scheme other than http(s) (javascript:, data:, a relative path) is
      // dropped the same way, which is also what keeps script out of an href.
      if (inLink || !WEB_URL.test(url)) return inner;
      return `<a href="${url}" target="_blank" rel="noopener noreferrer">${inner}</a>`;
    }
    if (code !== undefined) return `<code>${code}</code>`;
    if (bold !== undefined) return `<strong>${renderInline(bold, inLink)}</strong>`;
    return match;
  });
}

// A table row's cells. GitHub's rules: one leading and one trailing pipe are
// optional, and `\|` is a pipe inside a cell rather than a cell border.
function splitRow(text) {
  let row = text.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
  const cells = [];
  let cell = "";
  for (let i = 0; i < row.length; i++) {
    const ch = row[i];
    if (ch === "\\" && row[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (ch === "|") {
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += ch;
    }
  }
  cells.push(cell.trim());
  return cells;
}

// The line under a table's header: `|---|:---:|` and the like.
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const HR = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const HEADING = /^#{1,6}\s+(.*)$/;
const ADMONITION = /^\[!(\w+)\]/;
const FENCE = /^```/;
// escapeHtml already ran, so a blockquote marker is `&gt;`.
const QUOTE = /^&gt;\s?/;

function indentOf(spaces) {
  return spaces.replace(/\t/g, "    ").length;
}

/**
 * Render a GitHub release body to HTML for the update dialog.
 *
 * Covers what StemDeck's release notes use: headings, paragraphs, bullet and
 * numbered lists (nested by indenting two or more spaces), tables, horizontal
 * rules, blockquotes with GitHub admonitions, fenced code, bold, inline code,
 * http(s) links and shields.io badges.
 */
export function renderReleaseNotes(markdown) {
  const lines = escapeHtml(markdown)
    .split(/\r?\n/)
    .map((raw) => {
      const line = raw.replace(/\s+$/, "");
      const quoted = QUOTE.test(line);
      return { quoted, text: quoted ? line.replace(QUOTE, "") : line };
    });
  const out = [];
  // Open lists, outermost first. Each level keeps its last <li> open so a
  // deeper item can nest inside it.
  const lists = [];
  let inCode = false;
  let inQuote = false;
  const code = [];

  const closeList = () => {
    while (lists.length) out.push(`</li></${lists.pop().type}>`);
  };
  const closeQuote = () => {
    if (inQuote) {
      out.push("</blockquote>");
      inQuote = false;
    }
  };
  const isTableStart = (i) => {
    const head = lines[i];
    const rule = lines[i + 1];
    return Boolean(rule)
      && rule.quoted === head.quoted
      && head.text.includes("|")
      && rule.text.includes("|")
      && TABLE_RULE.test(rule.text)
      && splitRow(head.text).length === splitRow(rule.text).length;
  };

  for (let i = 0; i < lines.length; i++) {
    const { quoted } = lines[i];
    const line = lines[i].text;
    // Blockquote: GitHub admonitions use `> [!IMPORTANT]` and `> ...` lines,
    // and can wrap a fenced code block. The marker was stripped from every
    // line (so a blockquoted closing fence is still recognised), but the
    // <blockquote> wrapper only opens or closes outside a fence.
    if (!inCode) {
      if (quoted && !inQuote) {
        closeList();
        out.push("<blockquote>");
        inQuote = true;
      } else if (!quoted && inQuote) {
        closeList();
        closeQuote();
      }
    }

    if (FENCE.test(line)) {
      if (inCode) {
        out.push(`<pre><code>${code.join("\n")}</code></pre>`);
        code.length = 0;
        inCode = false;
      } else {
        closeList();
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      code.push(line);
      continue;
    }

    let m;
    if (isTableStart(i)) {
      closeList();
      const header = splitRow(line);
      const width = header.length;
      const rows = [];
      // The body ends at a blank line or at the first line without a pipe, so
      // a sentence written right under a table stays a paragraph.
      let j = i + 2;
      while (j < lines.length && lines[j].quoted === quoted && lines[j].text.trim() !== "" && lines[j].text.includes("|")) {
        rows.push(splitRow(lines[j].text));
        j++;
      }
      // Every row has the header's width: missing cells are empty, extra ones
      // are dropped, as GitHub does.
      const cells = (row, tag) => Array.from({ length: width }, (_, k) => `<${tag}>${renderInline(row[k] ?? "")}</${tag}>`).join("");
      // The wrapper scrolls sideways when a table is wider than the dialog.
      out.push(
        `<div class="release-table"><table><thead><tr>${cells(header, "th")}</tr></thead>`
        + `<tbody>${rows.map((row) => `<tr>${cells(row, "td")}</tr>`).join("")}</tbody></table></div>`,
      );
      i = j - 1;
    } else if ((m = ADMONITION.exec(line))) {
      // GitHub admonition label ([!IMPORTANT] -> "Important").
      const label = m[1].charAt(0) + m[1].slice(1).toLowerCase();
      out.push(`<p class="release-callout">${label}</p>`);
    } else if ((m = HEADING.exec(line))) {
      closeList();
      out.push(`<h4>${renderInline(m[1])}</h4>`);
    } else if (HR.test(line)) {
      // Checked before list items, which `* * *` would otherwise be.
      closeList();
      out.push("<hr>");
    } else if ((m = LIST_ITEM.exec(line))) {
      const indent = indentOf(m[1]);
      const type = /^\d/.test(m[2]) ? "ol" : "ul";
      while (lists.length && lists.at(-1).indent > indent) out.push(`</li></${lists.pop().type}>`);
      const top = lists.at(-1);
      if (top && indent <= top.indent + 1 && top.type === type) {
        // A sibling of the open item.
        out.push("</li>");
      } else {
        if (top && indent <= top.indent + 1) {
          // Same depth, other kind of list: the old list ends here.
          out.push(`</li></${lists.pop().type}>`);
        }
        // A numbered list keeps its first number, so one that a blank line
        // split in two still counts on.
        const first = type === "ol" ? parseInt(m[2], 10) : 1;
        out.push(type === "ol" && first !== 1 ? `<ol start="${first}">` : `<${type}>`);
        lists.push({ type, indent });
      }
      out.push(`<li>${renderInline(m[3])}`);
    } else if (line.trim() === "") {
      closeList();
    } else {
      closeList();
      out.push(`<p>${renderInline(line)}</p>`);
    }
  }
  if (inCode) out.push(`<pre><code>${code.join("\n")}</code></pre>`);
  closeList();
  closeQuote();
  return out.join("\n");
}
