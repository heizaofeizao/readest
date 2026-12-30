import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import {
  MdOutlineClose,
  MdOutlinePushPin,
  MdPushPin,
  MdOutlineTextFields,
  MdOutlineCode,
  MdOutlineImage,
  MdOutlineFindInPage,
  MdOutlinePalette,
} from 'react-icons/md';
import { VscSymbolVariable } from 'react-icons/vsc';

import { useEnv } from '@/context/EnvContext';
import { useBookData, useBookConfig } from '@/store/bookDataStore';
import { useReaderStore } from '@/store/readerStore';
import { useSidebarStore } from '@/store/sidebarStore';
import { useEditPanelStore } from '@/store/editPanelStore';
import { useTranslation } from '@/hooks/useTranslation';
import { eventDispatcher } from '@/utils/event';
import { Overlay } from '@/components/Overlay';
import {
  applyEpubCss,
  computeSigilSnippet,
  CSS_INJECTION_MARKER,
  freeImageEntry,
  hrefFromOpf,
  imageMediaType,
  launchSigil,
  readEpubEntry,
  readEpubStructure,
  replaceInEpub,
  resolveBookEpubPath,
  rewriteEpub,
  spliceBodyContent,
  srcFromEntry,
  STANDARD_CJK_CSS,
  type EpubStructure,
} from '@/services/epubEditService';

const MIN_PANEL_WIDTH = 380;
const MIN_PANEL_HEIGHT = 240;
const PANEL_MARGIN = 16;

type EditMode = 'source' | 'visual';

interface ChapterInfo {
  entry: string;
  title: string;
}

type DragMode = 'move' | 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

interface DragState {
  mode: DragMode;
  pointerId: number;
  startX: number;
  startY: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

const RESIZE_HANDLES: Array<{ mode: DragMode; className: string }> = [
  { mode: 'n', className: 'top-0 left-0 right-0 h-3 cursor-ns-resize z-10' },
  { mode: 's', className: 'bottom-0 left-0 right-0 h-3 cursor-ns-resize z-10' },
  { mode: 'e', className: 'right-0 top-0 bottom-0 w-3 cursor-ew-resize z-10' },
  { mode: 'w', className: 'left-0 top-0 bottom-0 w-3 cursor-ew-resize z-10' },
  { mode: 'ne', className: 'top-0 right-0 h-5 w-5 cursor-nesw-resize z-20' },
  { mode: 'nw', className: 'top-0 left-0 h-5 w-5 cursor-nwse-resize z-20' },
  { mode: 'se', className: 'bottom-0 right-0 h-5 w-5 cursor-nwse-resize z-20' },
  { mode: 'sw', className: 'bottom-0 left-0 h-5 w-5 cursor-nesw-resize z-20' },
];

const dirOfEntry = (entry: string): string => {
  const parts = entry.split('/');
  parts.pop();
  return parts.join('/');
};

const tocTitleFor = (
  entry: string,
  toc: Array<{ label: string; href: string }> | undefined,
): string => {
  if (!toc) return '';
  const item = toc.find((t) => entry.includes(t.href.split('#')[0] ?? t.href));
  return item?.label ?? '';
};

function insertAtCaret(text: string, snippet: string, ta: HTMLTextAreaElement | null): string {
  if (!ta) return text + snippet;
  const start = ta.selectionStart ?? text.length;
  const end = ta.selectionEnd ?? text.length;
  return text.slice(0, start) + snippet + text.slice(end);
}

// The in-reader EPUB editing panel (Readest Edit): chapter list, source and
// visual editing, image insertion, whole-book replace, CSS injection, and the
// Sigil jump. Saves write the EPUB on disk directly (no backups, per design).
const EditPanel: React.FC = () => {
  const _ = useTranslation();
  const { appService, envConfig } = useEnv();
  const { sideBarBookKey } = useSidebarStore();
  const { isEditPanelVisible, isEditPanelPinned, toggleEditPanel, toggleEditPanelPin } =
    useEditPanelStore();
  const recreateViewer = useReaderStore((s) => s.recreateViewer);
  const bookData = useBookData(sideBarBookKey);
  const bookConfig = useBookConfig(sideBarBookKey);
  const bookDoc = bookData?.bookDoc;
  const book = bookData?.book;

  const [structure, setStructure] = useState<EpubStructure | null>(null);
  const [epubPath, setEpubPath] = useState<string | null>(null);
  const [selectedEntry, setSelectedEntry] = useState<string | null>(null);
  const [rawText, setRawText] = useState('');
  const [text, setText] = useState('');
  const [mode, setMode] = useState<EditMode>('source');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [loadError, setLoadError] = useState('');

  const [showReplace, setShowReplace] = useState(false);
  const [findText, setFindText] = useState('');
  const [replaceText, setReplaceText] = useState('');
  const [useRegex, setUseRegex] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [replaceScope, setReplaceScope] = useState<'chapter' | 'book'>('chapter');

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const visualDirtyRef = useRef(false);

  const isEPUB = book?.format === 'EPUB';
  const isMobile = typeof window !== 'undefined' && window.innerWidth < 640;

  // Floating geometry for the detached (unpinned) panel. It defaults to the
  // right edge, then follows the user's drags and resizes from then on.
  const [float, setFloat] = useState<{
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);

  const floatGeom = useMemo(() => {
    if (float) return float;
    if (typeof window === 'undefined') return null;
    const width = Math.min(700, Math.max(MIN_PANEL_WIDTH, window.innerWidth * 0.4));
    const height = Math.max(MIN_PANEL_HEIGHT, window.innerHeight - PANEL_MARGIN * 2);
    return {
      left: window.innerWidth - width - PANEL_MARGIN,
      top: PANEL_MARGIN,
      width,
      height,
    };
  }, [float]);

  const dragRef = useRef<DragState | null>(null);

  const clampNum = (v: number, min: number, max: number) =>
    Math.min(Math.max(min, v), Math.max(min, max));

  const beginDrag = (mode: DragMode) => (e: React.PointerEvent) => {
    if (e.button !== 0 || isEditPanelPinned || !floatGeom) return;
    e.preventDefault();
    e.stopPropagation();
    dragRef.current = {
      mode,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      ...floatGeom,
    };
    try {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } catch {
      // Window-level listeners below still track the drag if capture is unavailable.
    }
  };

  // Track the drag on window instead of the handle element: pointer capture can
  // be lost when dragging to the screen edge or switching focus, which used to
  // leave a stale dragRef and make the panel jump on the next pointer move.
  useEffect(() => {
    const onWindowPointerMove = (e: PointerEvent) => {
      const s = dragRef.current;
      if (!s || e.pointerId !== s.pointerId) return;
      e.preventDefault();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const dx = e.clientX - s.startX;
      const dy = e.clientY - s.startY;

      if (s.mode === 'move') {
        setFloat({
          left: clampNum(s.left + dx, 0, vw - s.width),
          top: clampNum(s.top + dy, 0, vh - s.height),
          width: s.width,
          height: s.height,
        });
        return;
      }

      const west = s.mode.includes('w');
      const east = s.mode.includes('e');
      const north = s.mode.includes('n');
      const south = s.mode.includes('s');
      // Corner drags scale proportionally (等比); hold Shift for free resize.
      const proportional = s.mode.length === 2 && !e.shiftKey;

      const dw = east ? dx : west ? -dx : 0;
      const dh = south ? dy : north ? -dy : 0;

      let width: number;
      let height: number;
      if (proportional) {
        const ratio = s.width / s.height;
        const scaleX = (s.width + dw) / s.width;
        const scaleY = (s.height + dh) / s.height;
        const scale = Math.abs(scaleX - 1) > Math.abs(scaleY - 1) ? scaleX : scaleY;
        width = s.width * scale;
        height = width / ratio;
      } else {
        width = s.width + dw;
        height = s.height + dh;
      }

      const right = s.left + s.width;
      const bottom = s.top + s.height;
      // Anchor-based bounds keep the opposite edge fixed and the panel on screen.
      const maxWidth = west ? right : vw - s.left - PANEL_MARGIN / 2;
      const maxHeight = north ? bottom : vh - s.top - PANEL_MARGIN / 2;
      width = clampNum(width, Math.min(MIN_PANEL_WIDTH, maxWidth), maxWidth);
      height = clampNum(height, Math.min(MIN_PANEL_HEIGHT, maxHeight), maxHeight);

      const left = west ? right - width : s.left;
      const top = north ? bottom - height : s.top;

      setFloat({ left, top, width, height });
    };

    const endDrag = (e: PointerEvent) => {
      const s = dragRef.current;
      if (s && e.pointerId === s.pointerId) dragRef.current = null;
    };
    const onBlur = () => {
      dragRef.current = null;
    };

    window.addEventListener('pointermove', onWindowPointerMove, { passive: false });
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('pointermove', onWindowPointerMove);
      window.removeEventListener('pointerup', endDrag);
      window.removeEventListener('pointercancel', endDrag);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  const chapters: ChapterInfo[] = useMemo(() => {
    if (!structure) return [];
    return structure.spine.map((entry) => ({
      entry,
      title: tocTitleFor(entry, bookDoc?.toc) || entry.split('/').pop() || entry,
    }));
  }, [structure, bookDoc]);

  const showToast = useCallback((message: string, type: 'info' | 'error' = 'info') => {
    void eventDispatcher.dispatch('toast', { type, message, timeout: 3000 });
    setStatusMsg(message);
  }, []);

  // sideBarBookKey is nullable; only reload when the panel is bound to a book.
  // recreateViewer re-parses the edited EPUB from disk and remounts the reader,
  // so the currently-open view shows the saved content without leaving the book.
  const reloadBook = useCallback(
    (key: string | null) => {
      if (key) recreateViewer(envConfig, key);
    },
    [recreateViewer, envConfig],
  );

  // Resolve the book file path and load the zip structure once per book.
  useEffect(() => {
    if (!isEditPanelVisible || !isEPUB || !book || !appService) return;
    let cancelled = false;
    (async () => {
      setLoading(true);
      setLoadError('');
      try {
        const path = await resolveBookEpubPath(
          appService,
          (p, b) => appService.resolveFilePath(p, b),
          book,
        );
        if (!path) throw new Error(_('This book has no local file to edit'));
        const st = await readEpubStructure(path);
        if (cancelled) return;
        setEpubPath(path);
        setStructure(st);
        setSelectedEntry((prev) =>
          prev && st.spine.includes(prev) ? prev : (st.spine[0] ?? null),
        );
      } catch (error) {
        if (!cancelled) {
          setStatusMsg(String(error));
          setLoadError(String(error));
          setStructure(null);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isEditPanelVisible, isEPUB, book, appService, _]);

  // Load the selected chapter's raw XHTML (foliate reads the zip directly).
  useEffect(() => {
    if (!isEditPanelVisible || !bookDoc || !selectedEntry) return;
    const entry = selectedEntry;
    let cancelled = false;
    visualDirtyRef.current = false;
    (async () => {
      setLoading(true);
      try {
        let content = await bookDoc.loadText?.(entry);
        if ((content == null || content === '') && epubPath) {
          content = await readEpubEntry(epubPath, entry);
        }
        if (cancelled) return;
        const value = content ?? '';
        setRawText(value);
        setText(value);
        setDirty(false);
      } catch (error) {
        if (!cancelled) setStatusMsg(String(error));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isEditPanelVisible, selectedEntry, book?.hash, bookDoc, epubPath]);

  const buildVisualSrcDoc = useCallback(async (): Promise<string> => {
    let html = rawText || '<html><body></body></html>';
    if (bookDoc && structure) {
      const styles: string[] = [];
      for (const item of structure.manifest) {
        if (item.media_type === 'text/css') {
          const cssEntry = hrefFromOpf(structure.opf_dir, item.href);
          try {
            const css = await bookDoc.loadText?.(cssEntry);
            if (css) styles.push(css);
          } catch {
            // A missing stylesheet is not fatal for editing.
          }
        }
      }
      const styleTag = `<style>${styles.join('\n')}</style><style>html{background:#ffffff !important;color:#1a1a1a !important;}body{margin:1.2em !important;}</style>`;
      if (html.toLowerCase().includes('</head>')) {
        html = html.replace(/<\/head>/i, `${styleTag}</head>`);
      } else {
        html = styleTag + html;
      }
    }
    return html;
  }, [bookDoc, rawText, structure]);

  // (Re)build the visual iframe when entering visual mode.
  useEffect(() => {
    if (mode !== 'visual' || !isEditPanelVisible) return;
    let cancelled = false;
    (async () => {
      const srcdoc = await buildVisualSrcDoc();
      const iframe = iframeRef.current;
      if (!iframe || cancelled) return;
      iframe.srcdoc = srcdoc;
    })();
    return () => {
      cancelled = true;
    };
  }, [mode, isEditPanelVisible, buildVisualSrcDoc]);

  const setupIframe = useCallback(() => {
    const doc = iframeRef.current?.contentDocument;
    if (!doc) return;
    doc.designMode = 'on';
  }, []);

  const exec = useCallback((command: string, value?: string) => {
    const doc = iframeRef.current?.contentDocument;
    if (!doc) return;
    doc.designMode = 'on';
    doc.execCommand(command, false, value);
    visualDirtyRef.current = true;
    setDirty(true);
    iframeRef.current?.contentWindow?.focus();
  }, []);

  const currentVisualHtml = useCallback((): string => {
    const doc = iframeRef.current?.contentDocument;
    if (!doc) return text;
    return spliceBodyContent(rawText, doc.body?.innerHTML ?? '');
  }, [rawText, text]);

  const handleSave = useCallback(async () => {
    const path = epubPath;
    const entry = selectedEntry;
    if (!path || !entry || busy) return;
    setBusy(true);
    try {
      const content = mode === 'visual' ? currentVisualHtml() : text;
      if (content === rawText) {
        setDirty(false);
        visualDirtyRef.current = false;
        showToast('内容无变化，无需保存');
        return;
      }
      await rewriteEpub(path, [{ op: 'replace_entry', entry, content }]);
      setRawText(content);
      setText(content);
      setDirty(false);
      visualDirtyRef.current = false;
      reloadBook(sideBarBookKey);
      showToast(_('Saved. The book reloads with the new content.'));
    } catch (error) {
      showToast(String(error), 'error');
    } finally {
      setBusy(false);
    }
  }, [
    epubPath,
    selectedEntry,
    busy,
    mode,
    text,
    rawText,
    currentVisualHtml,
    sideBarBookKey,
    reloadBook,
    showToast,
    _,
  ]);

  const handleModeSwitch = useCallback(
    (next: EditMode) => {
      if (next === mode) return;
      if (next === 'source' && mode === 'visual' && visualDirtyRef.current) {
        try {
          setText(currentVisualHtml());
        } catch (error) {
          showToast(String(error), 'error');
          return;
        }
      }
      setMode(next);
    },
    [mode, currentVisualHtml, showToast],
  );

  const handleInsertImage = useCallback(
    async (file: File) => {
      const path = epubPath;
      const entry = selectedEntry;
      const st = structure;
      if (!path || !entry || !st || !appService || busy) return;
      setBusy(true);
      let tempName: string | null = null;
      try {
        // Stage the bytes through Temp so the Rust side can read them.
        tempName = `readest_edit_${Date.now()}_${file.name}`;
        await appService.writeFile(tempName, 'Temp', await file.arrayBuffer());
        const tempPath = await appService.resolveFilePath(tempName, 'Temp');

        const zipEntry = freeImageEntry(file.name, st.all_entries);
        const opfContent =
          (await bookDoc?.loadText?.(st.opf_entry)) ?? (await readEpubEntry(path, st.opf_entry));
        if (!opfContent) throw new Error(_('Cannot read the package manifest'));
        const mediaType = imageMediaType(file.name);
        const manifestId = `readest_edit_img_${Date.now()}`;
        const manifestHref = hrefFromOpf(st.opf_dir, zipEntry);
        const newOpf = opfContent.replace(
          /<\/manifest>/i,
          `<item id="${manifestId}" href="${manifestHref}" media-type="${mediaType}"/></manifest>`,
        );
        const imgSrc = srcFromEntry(dirOfEntry(entry), zipEntry);
        const tag = `<img src="${imgSrc}" alt="${manifestId}" />`;
        const bodyHtml =
          mode === 'visual' ? (iframeRef.current?.contentDocument?.body?.innerHTML ?? '') : null;
        const content =
          mode === 'visual'
            ? spliceBodyContent(rawText, bodyHtml! + tag)
            : insertAtCaret(text, tag, textareaRef.current);
        await rewriteEpub(path, [
          { op: 'add_binary_entry', entry: zipEntry, temp_path: tempPath },
          { op: 'replace_entry', entry: st.opf_entry, content: newOpf },
          { op: 'replace_entry', entry, content },
        ]);
        setRawText(content);
        setText(content);
        setStructure((prev) =>
          prev
            ? {
                ...prev,
                all_entries: [...prev.all_entries, zipEntry],
                manifest: [
                  ...prev.manifest,
                  { id: manifestId, href: manifestHref, media_type: mediaType },
                ],
              }
            : prev,
        );
        reloadBook(sideBarBookKey);
        showToast(_('Image inserted and manifest updated.'));
      } catch (error) {
        showToast(String(error), 'error');
      } finally {
        if (tempName) {
          await appService.deleteFile(tempName, 'Temp').catch(() => undefined);
        }
        setBusy(false);
      }
    },
    [
      epubPath,
      selectedEntry,
      structure,
      mode,
      text,
      rawText,
      bookDoc,
      sideBarBookKey,
      appService,
      reloadBook,
      showToast,
      _,
    ],
  );

  const handleReplace = useCallback(async () => {
    const path = epubPath;
    const entry = selectedEntry;
    if (!findText || busy) return;
    setBusy(true);
    try {
      if (replaceScope === 'book') {
        if (!path) throw new Error(_('This book has no local file to edit'));
        const [count, entries] = await replaceInEpub(
          path,
          findText,
          replaceText,
          useRegex,
          caseSensitive,
        );
        if (count > 0) {
          reloadBook(sideBarBookKey);
          // Read the chapter back from the rewritten file: the in-memory bookDoc
          // still holds the pre-replace bytes until recreateViewer finishes.
          const fresh = entry ? await readEpubEntry(path, entry) : null;
          if (fresh) {
            setRawText(fresh);
            setText(fresh);
            setDirty(false);
          }
        }
        showToast(
          _('Replaced {{count}} occurrence(s) in {{files}} file(s).', {
            count: String(count),
            files: String(entries.length),
          }),
        );
      } else {
        const re = new RegExp(
          useRegex ? findText : findText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
          caseSensitive ? 'g' : 'gi',
        );
        const content = mode === 'visual' ? currentVisualHtml() : text;
        const hits = content.match(re)?.length ?? 0;
        if (hits > 0) {
          const next = content.replace(re, replaceText);
          if (mode === 'visual') {
            const doc = iframeRef.current?.contentDocument;
            if (doc?.body) {
              const m = next.match(/<body\b[^>]*>([\s\S]*)<\/body>/i);
              if (m) doc.body.innerHTML = m[1]!;
            }
            visualDirtyRef.current = true;
          }
          setText(next);
          setDirty(true);
        }
        showToast(_('Replaced {{count}} occurrence(s) in this chapter.', { count: String(hits) }));
      }
    } catch (error) {
      showToast(String(error), 'error');
    } finally {
      setBusy(false);
    }
  }, [
    findText,
    replaceText,
    useRegex,
    caseSensitive,
    replaceScope,
    epubPath,
    selectedEntry,
    mode,
    text,
    currentVisualHtml,
    sideBarBookKey,
    reloadBook,
    showToast,
    _,
  ]);

  const handleInjectCss = useCallback(async () => {
    const path = epubPath;
    if (!path || busy) return;
    setBusy(true);
    try {
      const changed = await applyEpubCss(path, STANDARD_CJK_CSS, CSS_INJECTION_MARKER);
      // Only rebuild the reader when CSS actually changed on disk.
      if (changed.length > 0) reloadBook(sideBarBookKey);
      showToast(
        changed.length > 0
          ? _('Standard CJK font CSS applied to {{count}} stylesheet(s).', {
              count: String(changed.length),
            })
          : '标准 CJK 字体 CSS 已应用，无需重复注入',
      );
    } catch (error) {
      showToast(String(error), 'error');
    } finally {
      setBusy(false);
    }
  }, [epubPath, sideBarBookKey, busy, reloadBook, showToast, _]);

  const handleOpenSigil = useCallback(async () => {
    const path = epubPath;
    if (!path || !bookDoc || busy) return;
    setBusy(true);
    try {
      const { snippet, chapterHint } = await computeSigilSnippet(bookDoc, bookConfig);
      const message = await launchSigil(path, snippet, chapterHint);
      showToast(message);
    } catch (error) {
      showToast(String(error), 'error');
    } finally {
      setBusy(false);
    }
  }, [epubPath, bookDoc, bookConfig, busy, showToast]);

  if (!isEditPanelVisible || !isEPUB || !sideBarBookKey || !bookDoc) return null;

  const floating = !isEditPanelPinned && !isMobile && floatGeom;
  const panelStyle: React.CSSProperties = isMobile
    ? { position: 'fixed', inset: 0, width: '100%', height: '100%' }
    : isEditPanelPinned
      ? {
          position: 'relative',
          width: `clamp(${MIN_PANEL_WIDTH}px, 40vw, 700px)`,
          maxWidth: '60%',
        }
      : floating
        ? {
            position: 'fixed',
            left: floating.left,
            top: floating.top,
            width: floating.width,
            height: floating.height,
          }
        : {
            position: 'absolute',
            right: 0,
            width: `clamp(${MIN_PANEL_WIDTH}px, 40vw, 700px)`,
            maxWidth: '60%',
          };

  return (
    <>
      {isMobile && !isEditPanelPinned && (
        <Overlay className='z-[45] bg-black/50' onDismiss={() => toggleEditPanel()} />
      )}
      <div
        className={clsx(
          'editpanel-container flex select-none flex-col',
          'bg-base-200 font-sans text-base sm:text-sm',
          isEditPanelPinned ? 'full-height z-20' : 'z-[45] shadow-2xl',
        )}
        role='group'
        aria-label={_('Edit Book Content')}
        style={panelStyle}
      >
        <div
          className={clsx(
            'flex items-center justify-between px-4 py-2',
            'shrink-0 border-b border-base-300',
            floating && 'cursor-move touch-none',
          )}
          onPointerDown={beginDrag('move')}
        >
          <div className='flex items-center gap-2 font-semibold'>
            <VscSymbolVariable />
            {_('Edit Book Content')}
          </div>
          <div className='flex items-center gap-1' onPointerDown={(e) => e.stopPropagation()}>
            <button
              title={isEditPanelPinned ? _('Unpin') : _('Pin')}
              className='btn btn-ghost btn-sm h-8 min-h-8 w-8 p-0'
              onClick={() => toggleEditPanelPin()}
            >
              {isEditPanelPinned ? <MdPushPin /> : <MdOutlinePushPin />}
            </button>
            <button
              title={_('Close')}
              className='btn btn-ghost btn-sm h-8 min-h-8 w-8 p-0'
              onClick={() => toggleEditPanel()}
            >
              <MdOutlineClose />
            </button>
          </div>
        </div>

        {floating &&
          RESIZE_HANDLES.map((handle) => (
            <div
              key={handle.mode}
              className={`absolute touch-none ${handle.className}`}
              title={handle.mode.length === 2 ? '等比缩放（Shift 自由缩放）' : undefined}
              onPointerDown={beginDrag(handle.mode)}
            />
          ))}

        <div className='flex min-h-0 flex-1'>
          {/* Chapter list */}
          <div className='w-44 shrink-0 overflow-y-auto border-e border-base-300 bg-base-200/60'>
            {chapters.map((chapter, i) => (
              <button
                key={chapter.entry}
                className={clsx(
                  'block w-full truncate px-3 py-2 text-start text-xs hover:bg-base-300/60',
                  selectedEntry === chapter.entry && 'bg-base-300/80 font-medium',
                )}
                title={chapter.title}
                onClick={() => setSelectedEntry(chapter.entry)}
              >
                {i + 1}. {chapter.title}
              </button>
            ))}
            {loading && <div className='p-3 text-xs opacity-60'>{_('Loading…')}</div>}
          </div>

          {/* Editor column */}
          <div className='flex min-w-0 flex-1 flex-col'>
            {/* Toolbar */}
            <div className='flex flex-wrap items-center gap-1 border-b border-base-300 px-2 py-1.5'>
              <div className='join mr-1'>
                <button
                  className={clsx('btn btn-xs join-item', mode === 'source' && 'btn-active')}
                  onClick={() => handleModeSwitch('source')}
                  title={_('Source')}
                >
                  <MdOutlineCode />
                </button>
                <button
                  className={clsx('btn btn-xs join-item', mode === 'visual' && 'btn-active')}
                  onClick={() => handleModeSwitch('visual')}
                  title={_('Visual')}
                >
                  <MdOutlineTextFields />
                </button>
              </div>
              {mode === 'visual' && (
                <>
                  <button className='btn btn-xs' onClick={() => exec('bold')} title={_('Bold')}>
                    <b>B</b>
                  </button>
                  <button className='btn btn-xs' onClick={() => exec('italic')} title={_('Italic')}>
                    <i>I</i>
                  </button>
                  <button
                    className='btn btn-xs'
                    onClick={() => exec('underline')}
                    title={_('Underline')}
                  >
                    <u>U</u>
                  </button>
                  <button
                    className='btn btn-xs'
                    onClick={() => exec('strikeThrough')}
                    title={_('Strikethrough')}
                  >
                    <s>S</s>
                  </button>
                  <select
                    className='select select-xs'
                    defaultValue=''
                    onChange={(e) => {
                      if (e.target.value) exec('formatBlock', e.target.value);
                      e.target.value = '';
                    }}
                  >
                    <option value=''>{_('Style')}</option>
                    <option value='H1'>H1</option>
                    <option value='H2'>H2</option>
                    <option value='H3'>H3</option>
                    <option value='H4'>H4</option>
                    <option value='H5'>H5</option>
                    <option value='H6'>H6</option>
                    <option value='P'>P</option>
                    <option value='BLOCKQUOTE'>{_('Quote')}</option>
                  </select>
                  <button
                    className='btn btn-xs'
                    onClick={() => exec('justifyLeft')}
                    title={_('Align Left')}
                  >
                    ⬅
                  </button>
                  <button
                    className='btn btn-xs'
                    onClick={() => exec('justifyCenter')}
                    title={_('Center')}
                  >
                    ↔
                  </button>
                  <button
                    className='btn btn-xs'
                    onClick={() => exec('justifyRight')}
                    title={_('Align Right')}
                  >
                    ➡
                  </button>
                  <button
                    className='btn btn-xs'
                    onClick={() => exec('superscript')}
                    title={_('Superscript')}
                  >
                    x²
                  </button>
                  <button
                    className='btn btn-xs'
                    onClick={() => exec('subscript')}
                    title={_('Subscript')}
                  >
                    x₂
                  </button>
                  <label className='btn btn-xs' title={_('Text Color')}>
                    <MdOutlinePalette />
                    <input
                      type='color'
                      className='h-4 w-4 p-0'
                      onChange={(e) => exec('foreColor', e.target.value)}
                    />
                  </label>
                  <button
                    className='btn btn-xs'
                    onClick={() => {
                      const url = window.prompt(_('Link URL'));
                      if (url) exec('createLink', url);
                    }}
                    title={_('Link')}
                  >
                    🔗
                  </button>
                </>
              )}
              <button
                className='btn btn-xs'
                onClick={() => imageInputRef.current?.click()}
                title={_('Insert Image')}
              >
                <MdOutlineImage />
              </button>
              <input
                ref={imageInputRef}
                type='file'
                accept='image/png,image/jpeg,image/gif,image/webp,image/bmp,image/svg+xml'
                className='hidden'
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleInsertImage(file);
                  e.target.value = '';
                }}
              />
              <button
                className={clsx('btn btn-xs', showReplace && 'btn-active')}
                onClick={() => setShowReplace((v) => !v)}
                title={_('Find & Replace')}
              >
                <MdOutlineFindInPage />
              </button>
              <div className='ms-auto flex items-center gap-1'>
                <button
                  className='btn btn-xs'
                  onClick={() => void handleInjectCss()}
                  disabled={busy}
                  title={_('Apply Standard CJK Font CSS (whole book)')}
                >
                  {_('CJK CSS')}
                </button>
                <button
                  className='btn btn-xs'
                  onClick={() => void handleOpenSigil()}
                  disabled={busy}
                  title={_('Open in Sigil at the current reading position')}
                >
                  Sigil
                </button>
                <button
                  className={clsx('btn btn-xs btn-primary', dirty && 'btn-warning')}
                  onClick={() => void handleSave()}
                  disabled={busy || loading || !dirty}
                >
                  {busy ? _('Saving…') : _('Save')}
                </button>
              </div>
            </div>

            {/* Replace panel */}
            {showReplace && (
              <div className='flex flex-col gap-1 border-b border-base-300 px-2 py-2'>
                <div className='flex items-center gap-1'>
                  <input
                    className='input input-xs w-40'
                    placeholder={_('Find')}
                    value={findText}
                    onChange={(e) => setFindText(e.target.value)}
                  />
                  <input
                    className='input input-xs w-40'
                    placeholder={_('Replace with')}
                    value={replaceText}
                    onChange={(e) => setReplaceText(e.target.value)}
                  />
                  <select
                    className='select select-xs w-28'
                    value={replaceScope}
                    onChange={(e) => setReplaceScope(e.target.value as 'chapter' | 'book')}
                  >
                    <option value='chapter'>{_('This Chapter')}</option>
                    <option value='book'>{_('Whole Book')}</option>
                  </select>
                  <button
                    className='btn btn-xs btn-primary'
                    onClick={() => void handleReplace()}
                    disabled={busy}
                  >
                    {_('Replace All')}
                  </button>
                </div>
                <div className='flex items-center gap-3 text-xs'>
                  <label className='flex items-center gap-1'>
                    <input
                      type='checkbox'
                      className='checkbox checkbox-xs'
                      checked={useRegex}
                      onChange={(e) => setUseRegex(e.target.checked)}
                    />
                    {_('Regex')}
                  </label>
                  <label className='flex items-center gap-1'>
                    <input
                      type='checkbox'
                      className='checkbox checkbox-xs'
                      checked={caseSensitive}
                      onChange={(e) => setCaseSensitive(e.target.checked)}
                    />
                    {_('Case Sensitive')}
                  </label>
                </div>
              </div>
            )}

            {/* Editor area */}
            <div className='relative min-h-0 flex-1 overflow-hidden bg-base-100'>
              {loadError && (
                <div
                  className='absolute inset-x-0 top-0 z-10 whitespace-pre-wrap break-all border-b border-error/40 bg-error/10 px-3 py-2 text-xs text-error'
                  title={loadError}
                >
                  {loadError}
                </div>
              )}
              {mode === 'source' ? (
                <textarea
                  ref={textareaRef}
                  className='h-full w-full resize-none p-3 font-mono text-xs leading-5'
                  spellCheck={false}
                  value={text}
                  onChange={(e) => {
                    setText(e.target.value);
                    setDirty(true);
                  }}
                />
              ) : (
                <iframe
                  ref={iframeRef}
                  className='h-full w-full bg-white'
                  title='visual-editor'
                  onLoad={setupIframe}
                />
              )}
            </div>

            {/* Status bar */}
            <div className='flex items-center justify-between gap-2 border-t border-base-300 px-3 py-1 text-xs'>
              <span className='truncate opacity-70' title={statusMsg}>
                {statusMsg || (dirty ? _('Unsaved changes') : (selectedEntry ?? ''))}
              </span>
            </div>
          </div>
        </div>
      </div>
    </>
  );
};

export default EditPanel;
