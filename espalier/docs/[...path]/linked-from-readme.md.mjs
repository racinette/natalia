import path from "node:path";
import { createAggregateLinter } from "espalier";

const README_PATH = "docs/README.md";
const MARKDOWN_LINK_RE = /!?\[[^\]]*\]\(([^)]+)\)/g;

export const aggregate = true;

export const description =
  "every guide under docs/ is linked from docs/README.md with no broken links";

export const guidance = `Link every Markdown guide under \`docs/\` (including \`docs/primitives/\` and \`docs/implementation-details/\`) from \`docs/README.md\`, and remove or update links there when a guide is renamed or deleted.`;

function extractDocLinks(markdown) {
  const links = [];
  const lines = markdown.split(/\r?\n/);
  let inFence = false;
  let fenceChar = "";

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (ch === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      continue;
    }
    if (inFence) continue;

    // Strip inline code spans so literal link examples in backticks are ignored.
    const withoutCode = line.replace(/`[^`]*`/g, "");

    for (const match of withoutCode.matchAll(MARKDOWN_LINK_RE)) {
      if (match[0].startsWith("!")) continue;
      let raw = match[1].trim();
      if (raw.startsWith("<") && raw.endsWith(">")) {
        raw = raw.slice(1, -1).trim();
      }
      const target = raw.split(/\s+/)[0].split("#")[0];
      if (
        !target ||
        target.startsWith("http://") ||
        target.startsWith("https://") ||
        target.startsWith("mailto:") ||
        target.startsWith("/")
      ) {
        continue;
      }
      const resolved = path.posix.normalize(path.posix.join("docs", target));
      links.push({ rawTarget: target, resolved, line: i + 1 });
    }
  }

  return links;
}

export const lint = createAggregateLinter(async ({ matches, read, emit }) => {
  const governed = new Set(matches.map((m) => m.path));
  if (!governed.has(README_PATH)) {
    emit({
      code: "missing_docs_readme",
      path: README_PATH,
      message: `${README_PATH} is missing from governed docs/ Markdown files.`,
    });
    return;
  }

  const readme = await read(README_PATH);
  const links = extractDocLinks(readme);
  const linkedDocs = new Set(links.map((l) => l.resolved));

  for (const { path: docPath } of matches) {
    if (docPath === README_PATH) continue;
    if (!linkedDocs.has(docPath)) {
      emit({
        code: "unlinked_doc",
        path: README_PATH,
        message: `Guide "${docPath}" is not linked from ${README_PATH}.`,
      });
    }
  }

  for (const link of links) {
    if (!link.resolved.startsWith("docs/") || !link.resolved.endsWith(".md")) {
      continue;
    }
    if (link.resolved === README_PATH) continue;
    if (!governed.has(link.resolved)) {
      emit({
        code: "broken_doc_link",
        path: README_PATH,
        line: link.line,
        message: `Link "${link.rawTarget}" in ${README_PATH} resolves to "${link.resolved}", which is not a governed guide.`,
      });
    }
  }
});
