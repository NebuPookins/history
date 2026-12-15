#!/usr/bin/env node
"use strict";

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (data += chunk));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

function escapeHtml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Parses simple "key: value" lines inside a flashcard block, where a value
// may continue onto following lines (e.g. a multi-sentence "back"). A line
// starts a new field only if the text before its first colon is one of the
// known field names; otherwise it's treated as a continuation of the current
// field, so values (and their continuation lines) may safely contain their
// own colons (e.g. "front: What time is 3:00 in 24hr format?" or a
// continuation line like "Note: this is disputed by some historians.").
const KNOWN_FIELDS = new Set(["front", "back", "url"]);

function parseFlashcardBlock(body) {
  const fields = {};
  let currentKey = null;
  body.split("\n").forEach((line) => {
    const idx = line.indexOf(":");
    const candidateKey = idx === -1 ? "" : line.slice(0, idx).trim().toLowerCase();
    if (idx !== -1 && KNOWN_FIELDS.has(candidateKey)) {
      fields[candidateKey] = line.slice(idx + 1).trim();
      currentKey = candidateKey;
    } else if (currentKey) {
      const trimmed = line.trim();
      // No separator if the value only starts below its key ("back:" alone).
      if (trimmed) fields[currentKey] += (fields[currentKey] ? "\n" : "") + trimmed;
    }
  });
  return fields;
}

function toHtmlLines(escapedStr) {
  return escapedStr.replace(/\n/g, "<br>");
}

function renderFlashcard(fields) {
  const url = fields.url || "";
  const frontEscaped = escapeHtml(fields.front || "");
  const backEscaped = escapeHtml(fields.back || "");
  const front = toHtmlLines(frontEscaped);
  const back = toHtmlLines(backEscaped);
  // Omitted rather than left as an empty line: a blank line would end the
  // raw HTML block mid-card.
  const imgLines = url ? [`<img src="${escapeHtml(url)}" alt="${frontEscaped}">`] : [];

  return [
    `<div class="flashcard">`,
    `<div class="flashcard-inner">`,
    `<div class="flashcard-front">`,
    ...imgLines,
    `<p class="flashcard-question">${front}</p>`,
    `<p class="flashcard-hint">Click to reveal</p>`,
    `</div>`,
    `<div class="flashcard-back">`,
    `<p class="flashcard-answer">${back}</p>`,
    `</div>`,
    `</div>`,
    `</div>`,
  ].join("\n");
}

// A fence line opens or closes a fenced code block: three or more backticks
// or tildes, then an optional info string (e.g. "flashcard"). As in
// CommonMark, a backtick fence's info string may not contain backticks, so a
// line like "```x``` is code" is inline code rather than a fence.
const FENCE_LINE = /^[ \t]*(`{3,}|~{3,})(.*?)[ \t]*\r?$/;

function parseFence(line) {
  const match = FENCE_LINE.exec(line);
  if (!match) return null;
  const [, run, info] = match;
  return run[0] === "`" && info.includes("`")
    ? null
    : { char: run[0], length: run.length, info: info.trim() };
}

// A block is closed by a bare fence of the same character, at least as long.
const closes = (opener, fence) =>
  fence !== null && fence.char === opener.char && fence.length >= opener.length && fence.info === "";

const isFlashcardOpener = (fence) => fence.char === "`" && fence.length === 3 && fence.info === "flashcard";

function findIndexFrom(lines, from, predicate) {
  for (let i = from; i < lines.length; i++) if (predicate(lines[i])) return i;
  return -1;
}

// A card's body may not cross any line starting with ```, so a malformed card
// (e.g. closed at the end of its last line) stays visible as a code block
// instead of swallowing the content after it. Returns -1 for such a card.
function cardEnd(lines, start, opener) {
  const end = findIndexFrom(lines, start + 1, (line) => /^[ \t]*```/.test(line));
  return end !== -1 && closes(opener, parseFence(lines[end])) ? end : -1;
}

// Any other fenced block runs to its closing fence. Returns -1, passing the
// opener over, if the block is never closed or if a card opens inside a block
// that the card's own closing ``` would end (so it can't be a nested example).
// CommonMark would extend such a block further, but a line that only looks
// like a fence (inside an indented code block or a raw HTML block such as
// <pre>) would then hide the cards below it.
const BARE_CARD_FENCE = { char: "`", length: 3, info: "" };

function blockEnd(lines, start, opener) {
  const cardCanNest = !closes(opener, BARE_CARD_FENCE);
  const end = findIndexFrom(lines, start + 1, (line) => {
    const fence = parseFence(line);
    return closes(opener, fence) || (!cardCanNest && fence !== null && isFlashcardOpener(fence));
  });
  return end !== -1 && closes(opener, parseFence(lines[end])) ? end : -1;
}

// Prefixes every line of `text` with the leading whitespace of `line`.
const indentLike = (line, text) => text.replace(/^/gm, /^[ \t]*/.exec(line)[0]);

// Replaces each ```flashcard fenced block with rendered HTML. Other fenced
// code blocks are copied through untouched, so a flashcard shown as an
// example inside one (e.g. in a ````markdown block) stays literal code.
//
// The card is emitted as a raw HTML block, which in CommonMark only ends at a
// blank line. Pad it with blank lines on both sides so that text written
// directly after the closing fence (as is legal after a code fence) is still
// parsed as Markdown rather than absorbed into the HTML block verbatim. Each
// line also keeps the fence's indentation, so a card nested in a list item
// stays inside that item instead of ending the list.
function processContent(content) {
  if (!content.includes("```flashcard")) return content;
  const lines = content.split("\n");
  const chunks = [];
  let i = 0;
  while (i < lines.length) {
    const opener = parseFence(lines[i]);
    const isCard = opener !== null && isFlashcardOpener(opener);
    const end = opener === null ? -1 : isCard ? cardEnd(lines, i, opener) : blockEnd(lines, i, opener);
    if (end === -1) {
      chunks.push([lines[i]]);
      i += 1;
    } else if (isCard) {
      const card = renderFlashcard(parseFlashcardBlock(lines.slice(i + 1, end).join("\n")));
      chunks.push(["", indentLike(lines[i], card), ""]);
      i = end + 1;
    } else {
      chunks.push(lines.slice(i, end + 1));
      i = end + 1;
    }
  }
  return chunks.flat().join("\n");
}

// book.items is an array of entries, each either {"Chapter": {...}},
// {"PartTitle": "..."}, or {"Separator": null}. Only Chapter entries
// carry renderable content, and each chapter's sub_items form a nested
// tree that must be walked too.
function walkItems(items) {
  for (const item of items) {
    if (item.Chapter) {
      item.Chapter.content = processContent(item.Chapter.content);
      if (item.Chapter.sub_items) {
        walkItems(item.Chapter.sub_items);
      }
    }
  }
}

async function main() {
  const args = process.argv.slice(2);

  // mdbook first calls `<command> supports <renderer>` to check
  // compatibility; exit 0 means "yes, I support this renderer".
  if (args[0] === "supports") {
    process.exit(0);
  }

  // Actual preprocessing: mdbook sends JSON `[context, book]` on stdin
  // and expects the modified `book` JSON back on stdout.
  const input = await readStdin();
  const [, book] = JSON.parse(input);

  walkItems(book.items);

  process.stdout.write(JSON.stringify(book));
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  escapeHtml,
  parseFlashcardBlock,
  toHtmlLines,
  renderFlashcard,
  processContent,
  walkItems,
};
