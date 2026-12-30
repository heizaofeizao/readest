import { invoke } from '@tauri-apps/api/core';

import type { Book } from '@/types/book';
import type { BookDoc } from '@/libs/document';
import { getLocalBookFilename } from '@/utils/book';
import { isValidURL } from '@/utils/misc';

// Frontend surface of the book_edit.rs Tauri commands (Readest Edit).

export interface ManifestItem {
  id: string;
  href: string;
  media_type: string;
  properties?: string;
}

export interface EpubStructure {
  opf_entry: string;
  opf_dir: string;
  manifest: ManifestItem[];
  spine: string[];
  all_entries: string[];
}

export type EditOp =
  | { op: 'replace_entry'; entry: string; content: string }
  | { op: 'add_text_entry'; entry: string; content: string }
  | { op: 'add_binary_entry'; entry: string; temp_path: string }
  | { op: 'delete_entry'; entry: string };

export const CSS_INJECTION_MARKER = '/* ===== Readest Edit 注入样式 ===== */';

export const readEpubStructure = (path: string): Promise<EpubStructure> =>
  invoke('read_epub_structure', { path });

export const readEpubEntry = (path: string, entry: string): Promise<string> =>
  invoke('read_epub_entry', { path, entry });

export const rewriteEpub = (path: string, ops: EditOp[]): Promise<string[]> =>
  invoke('rewrite_epub', { path, ops });

export const replaceInEpub = (
  path: string,
  find: string,
  replacement: string,
  isRegex: boolean,
  caseSensitive: boolean,
): Promise<[number, string[]]> =>
  invoke('replace_in_epub', { path, find, replacement, isRegex, caseSensitive });

export const applyEpubCss = (path: string, css: string, marker: string): Promise<string[]> =>
  invoke('apply_epub_css', { path, css, marker });

export const launchSigil = (
  path: string,
  snippet: string,
  chapterHint: string | null,
): Promise<string> => invoke('launch_sigil', { epubPath: path, snippet, chapterHint });

/**
 * Absolute path of the book file on disk, for managed copies and in-place
 * books alike (mirrors resolveBookContentSource's managed/external order).
 * Null when the book has no local file (e.g. streamed).
 */
export const resolveBookEpubPath = async (
  fsLike: { exists: (path: string, base: 'Books' | 'None') => Promise<boolean> },
  resolveFilePath: (path: string, base: 'Books' | 'None') => Promise<string>,
  book: Book,
): Promise<string | null> => {
  try {
    const managedPath = getLocalBookFilename(book);
    if (await fsLike.exists(managedPath, 'Books')) {
      return await resolveFilePath(managedPath, 'Books');
    }
    if (book.filePath && !isValidURL(book.filePath)) {
      if (await fsLike.exists(book.filePath, 'None')) {
        return book.filePath;
      }
    }
  } catch {
    // A missing/unreadable book file is reported as null.
  }
  return null;
};

export interface SigilSnippet {
  snippet: string;
  chapterHint: string | null;
  index: number | null;
}

interface ParsedXPointer {
  index: number;
  steps: Array<{ tag: string; nth: number | null }>;
  textNodeIndex: number | null;
  textOffset: number;
}

/**
 * Parses KOReader-style xpointers like
 * `/body/DocFragment[12]/body/div/div[15]/text()[1].113`.
 * `DocFragment[N]` is foliate section N-1 (see utils/xcfi.ts).
 */
export const parseXPointer = (xpointer: string): ParsedXPointer | null => {
  const match = xpointer.match(/^\/body\/DocFragment(?:\[(\d+)\])?(?:\/body(.*))?$/);
  if (!match) return null;
  const index = match[1] ? parseInt(match[1]!, 10) - 1 : 0;
  const rest = match[2] ?? '';
  const steps: ParsedXPointer['steps'] = [];
  let textNodeIndex: number | null = null;
  let textOffset = 0;
  for (const step of rest.split('/')) {
    if (!step) continue;
    const textMatch = step.match(/^text\(\)\[(\d+)\](?:\.(\d+))?$/);
    if (textMatch) {
      textNodeIndex = parseInt(textMatch[1]!, 10) - 1;
      textOffset = textMatch[2] ? parseInt(textMatch[2]!, 10) : 0;
      break;
    }
    const elMatch = step.match(/^([\w-]+)(?:\[(\d+)\])?$/);
    if (elMatch) {
      steps.push({
        tag: elMatch[1]!,
        nth: elMatch[2] ? parseInt(elMatch[2]!, 10) : null,
      });
    }
  }
  return { index, steps, textNodeIndex, textOffset };
};

const isSafeSnippet = (text: string): boolean => text.length > 0 && !/[<>&]/.test(text);

const cleanSnippet = (raw: string): string => raw.replace(/\s+/g, ' ').trim();

/**
 * Builds a short unique text snippet around the current reading position,
 * used to jump Sigil to the same passage via its find panel. Accepts the
 * book config as stored (its location/xpointer fields are the only ones used).
 */
export const computeSigilSnippet = async (
  bookDoc: BookDoc,
  config: { location?: string | null; xpointer?: string | null } | null | undefined,
): Promise<SigilSnippet> => {
  const chapterHintFrom = (index: number): string | null => {
    const href = bookDoc.sections[index]?.href;
    if (!href) return null;
    const item = bookDoc.toc?.find((t) => href.includes(t.href.split('#')[0] ?? ''));
    return item ? item.label : null;
  };

  // 1. Resolve the saved CFI through foliate: index + anchor (Range|number).
  if (config?.location && bookDoc.resolveCFI) {
    try {
      const resolved = bookDoc.resolveCFI(config.location);
      if (resolved) {
        const { index, anchor } = resolved;
        const doc = await bookDoc.sections[index]?.createDocument?.();
        if (doc) {
          const a = anchor?.(doc);
          if (a instanceof Range) {
            const { startContainer, startOffset } = a;
            if (startContainer.nodeType === Node.TEXT_NODE) {
              const text = cleanSnippet(startContainer.textContent ?? '');
              if (isSafeSnippet(text)) {
                const start = Math.max(0, startOffset - 12);
                const snippet = text.slice(start, start + 60);
                if (isSafeSnippet(snippet)) {
                  return { snippet, chapterHint: chapterHintFrom(index), index };
                }
              }
            }
          } else if (typeof a === 'number') {
            const text = cleanSnippet(doc.body?.textContent ?? '');
            const snippet = text.slice(Math.max(0, a - 12), Math.max(0, a - 12) + 60);
            if (isSafeSnippet(snippet)) {
              return { snippet, chapterHint: chapterHintFrom(index), index };
            }
          }
        }
        return { snippet: '', chapterHint: chapterHintFrom(index), index };
      }
    } catch {
      // fall through to the xpointer path
    }
  }

  // 2. Parse the saved KOReader xpointer manually and walk the section DOM.
  if (config?.xpointer) {
    const parsed = parseXPointer(config.xpointer);
    if (parsed && parsed.index >= 0 && parsed.index < bookDoc.sections.length) {
      try {
        const doc = await bookDoc.sections[parsed.index]!.createDocument();
        let element: Element = doc.body ?? doc.documentElement;
        let ok = true;
        for (const step of parsed.steps) {
          const children = Array.from(element.children).filter(
            (child) => child.localName === step.tag.toLowerCase(),
          );
          const next = step.nth !== null ? children[step.nth - 1] : (children[0] ?? null);
          if (!next) {
            ok = false;
            break;
          }
          element = next;
        }
        if (ok && parsed.textNodeIndex !== null) {
          const textNodes = Array.from(element.childNodes).filter(
            (node) => node.nodeType === Node.TEXT_NODE,
          ) as Text[];
          const node = textNodes[parsed.textNodeIndex];
          const raw = node?.textContent ?? '';
          const text = cleanSnippet(raw);
          if (isSafeSnippet(text)) {
            // Offsets are into the raw node text; approximate on the cleaned one.
            const approx = Math.min(parsed.textOffset, text.length);
            const start = Math.max(0, approx - 12);
            const snippet = text.slice(start, start + 60);
            if (isSafeSnippet(snippet)) {
              return { snippet, chapterHint: chapterHintFrom(parsed.index), index: parsed.index };
            }
          }
        }
        return { snippet: '', chapterHint: chapterHintFrom(parsed.index), index: parsed.index };
      } catch {
        // fall through
      }
    }
  }

  // 3. No locator at all: let Sigil open at the book's start.
  return { snippet: '', chapterHint: null, index: null };
};

/** Joins a zip entry with a base directory for href-style references. */
export const zipJoin = (dir: string, name: string): string => (dir ? `${dir}/${name}` : name);

/** Relative href from the OPF directory to a zip entry. */
export const hrefFromOpf = (opfDir: string, entry: string): string => {
  const opfParts = opfDir ? opfDir.split('/').filter(Boolean) : [];
  const entryParts = entry.split('/').filter(Boolean);
  let common = 0;
  while (
    common < opfParts.length &&
    common < entryParts.length - 1 &&
    opfParts[common] === entryParts[common]
  ) {
    common++;
  }
  const ups = opfParts.length - common;
  const downs = entryParts.slice(common);
  const parts = [...Array.from({ length: ups }, () => '..'), ...downs];
  return parts.length > 0 ? parts.join('/') : entry;
};

/** Relative src from an XHTML entry's directory to a zip entry. */
export const srcFromEntry = (entryDir: string, target: string): string =>
  hrefFromOpf(entryDir, target);

export const imageMediaType = (filename: string): string => {
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  switch (ext) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    case 'svg':
      return 'image/svg+xml';
    case 'bmp':
      return 'image/bmp';
    default:
      return 'application/octet-stream';
  }
};

/** Strips path separators and XML/attribute-unsafe characters from a zip entry name part. */
const sanitizeEntryPart = (part: string): string =>
  part
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*&'();=]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 80);

/** Finds a safe Images/<name> that does not collide with an existing entry. */
export const freeImageEntry = (filename: string, allEntries: string[]): string => {
  const baseName = filename.replace(/\\/g, '/').split('/').pop() ?? '';
  const dot = baseName.lastIndexOf('.');
  const base = sanitizeEntryPart(dot > 0 ? baseName.slice(0, dot) : baseName) || 'image';
  const extPart = dot > 0 ? sanitizeEntryPart(baseName.slice(dot + 1).toLowerCase()) : '';
  const ext = extPart ? `.${extPart}` : '';
  let candidate = `Images/${base}${ext}`;
  let n = 1;
  while (allEntries.includes(candidate)) {
    candidate = `Images/${base}_${n}${ext}`;
    n++;
  }
  return candidate;
};

/** Self-closes HTML void tags so contenteditable output stays XHTML-safe. */
export const fixVoidTags = (html: string): string =>
  html.replace(
    /<(area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)((?:[^>"']|"[^"]*"|'[^']*')*?)(?<!\/)>/gi,
    '<$1$2 />',
  );

const XML_ENTITIES = new Set(['amp', 'lt', 'gt', 'quot', 'apos']);

const decodeNamedEntity = (name: string): string | null => {
  if (typeof document === 'undefined') return null;
  const el = document.createElement('span');
  el.innerHTML = `&${name};`;
  const decoded = el.textContent ?? '';
  return decoded === `&${name};` ? null : decoded;
};

/** Converts HTML named entities (e.g. &nbsp;) into XHTML-legal numeric char refs. */
export const xhtmlSafeInnerHtml = (html: string): string =>
  html
    .replace(
      /&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]*)(;?)/g,
      (_match, body: string, semi: string) => {
        if (body.startsWith('#') || XML_ENTITIES.has(body)) return `&${body};`;
        const decoded = decodeNamedEntity(body);
        if (decoded !== null) {
          return [...decoded].map((ch) => `&#${ch.codePointAt(0)};`).join('');
        }
        return `&amp;${body}${semi}`;
      },
    )
    .replace(/&(?![A-Za-z0-9#])/g, '&amp;');

/** Splices new body innerHTML into the original raw XHTML. */
export const spliceBodyContent = (rawXhtml: string, newInnerHtml: string): string => {
  const openMatch = rawXhtml.match(/<body\b[^>]*>/i);
  if (!openMatch || openMatch.index === undefined) {
    throw new Error('cannot locate <body> in chapter');
  }
  const start = openMatch.index + openMatch[0].length;
  const end = rawXhtml.toLowerCase().lastIndexOf('</body>');
  if (end < 0) throw new Error('cannot locate </body> in chapter');
  return (
    rawXhtml.slice(0, start) +
    '\n' +
    fixVoidTags(xhtmlSafeInnerHtml(newInnerHtml)) +
    '\n' +
    rawXhtml.slice(end)
  );
};

/** Standard CJK font CSS injected by the one-click tool (idempotent). */
export const STANDARD_CJK_CSS = `${CSS_INJECTION_MARKER}
body {
  font-family: "Source Han Serif SC", "Noto Serif CJK SC", "思源宋体", "Microsoft YaHei", serif !important;
  line-height: 1.75 !important;
}
p, div, span, li, h1, h2, h3, h4, h5, h6 {
  font-family: inherit !important;
  text-align: inherit;
}
h1, h2, h3, h4, h5, h6 {
  font-weight: 700 !important;
}
* {
  -webkit-font-smoothing: antialiased;
}`;
