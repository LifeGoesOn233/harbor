import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon, type ISearchResultChangeEvent } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal } from "@xterm/xterm";
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { harborWs } from "../api/client";
import {
  acquireWebgl,
  markWebglHidden,
  refreshTerminalRenderer,
  releaseWebgl,
} from "../api/webglPool";
import type { SessionSummary } from "../generated";
import { selectHasBlockingOverlay, useOverlayStore } from "../stores/overlayStore";
import {
  resolveEffectiveTerminalXtermTheme,
  type AppearanceSettings,
} from "../utils/appearance";
import { shouldBypassTerminalKeyEvent } from "../utils/shortcuts";
import { containTerminalIme } from "../utils/terminalIme";
import { createTerminalLinkController } from "./useTerminalLinks";
import { useTerminalSizing } from "./useTerminalSizing";

// Matches terminal query responses auto-emitted during buffered replay (e.g. DSR/DECRPM/OSC 10-11)
const TERMINAL_QUERY_REPLY_RE = /^\x1b(\[[?>0-9;]*([cRn]|\$y)|\](10|11);)/;

const HISTORY_EXPAND_STEP_ROWS = 2000;
const MAX_INLINE_HISTORY_ROWS = 10_000;

export interface TerminalHistoryBannerState {
  snapshotRows: number;
  totalRows: number;
  truncated: boolean;
  atTop: boolean;
  loading: boolean;
}

interface UseTerminalLifecycleArgs {
  session: SessionSummary;
  visible: boolean;
  focused: boolean;
  appearance: AppearanceSettings;
  containerRef: MutableRefObject<HTMLDivElement | null>;
  termRef: MutableRefObject<Terminal | null>;
  fitRef: MutableRefObject<FitAddon | null>;
  searchRef: MutableRefObject<SearchAddon | null>;
  visibleRef: MutableRefObject<boolean>;
  focusedRef: MutableRefObject<boolean>;
  appearanceRef: MutableRefObject<AppearanceSettings>;
  sessionRef: MutableRefObject<SessionSummary>;
  onFocusRef: MutableRefObject<(sessionId: string) => void>;
  onUserInputRef: MutableRefObject<((sessionId: string) => void) | undefined>;
  onOpenFileLinkRef: MutableRefObject<
    | ((
        session: SessionSummary,
        relPath: string,
        opts?: { startLine?: number; endLine?: number },
      ) => void)
    | undefined
  >;
  onOpenSearch: () => void;
  onSearchResults: (res: ISearchResultChangeEvent) => void;
  onLinkHint: (hint: string | null) => void;
  onShowTempToast: (msg: string) => void;
}

export function useTerminalLifecycle({
  session,
  visible,
  focused,
  appearance,
  containerRef,
  termRef,
  fitRef,
  searchRef,
  visibleRef,
  focusedRef,
  appearanceRef,
  sessionRef,
  onFocusRef,
  onUserInputRef,
  onOpenFileLinkRef,
  onOpenSearch,
  onSearchResults,
  onLinkHint,
  onShowTempToast,
}: UseTerminalLifecycleArgs) {
  const isStopped = session.facts.process === "stopped";
  const isStoppedRef = useRef(isStopped);
  isStoppedRef.current = isStopped;
  const canAcceptInput = session.facts.process === "running";
  const canAcceptInputRef = useRef(canAcceptInput);
  canAcceptInputRef.current = canAcceptInput;
  const isDeferredResizePreset = session.preset_id === "agy";
  const deferLocalResizeRef = useRef(isDeferredResizePreset);
  if (isDeferredResizePreset) {
    deferLocalResizeRef.current = true;
  }

  const ACK_THRESHOLD_BYTES = 8192;

  const unsubRef = useRef<(() => void) | null>(null);
  const sawInitialSyncRef = useRef(false);
  const hydratingRef = useRef(false);
  const snapshotBytesLeftRef = useRef(0);
  const snapshotChunksRef = useRef<Uint8Array[]>([]);
  const snapshotExpectedSizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const pendingChunksRef = useRef<Uint8Array[]>([]);
  const writeRafRef = useRef<number | null>(null);
  const unackedBytesRef = useRef(0);
  const savedScrollTopRef = useRef<number | null>(null);
  const scrollAnchorRef = useRef<{ oldBufferLength: number; oldViewportY: number } | null>(null);

  const [historyMeta, setHistoryMeta] = useState<{
    snapshotRows: number;
    totalRows: number;
    truncated: boolean;
  } | null>(null);
  const [atTop, setAtTop] = useState(false);
  const [loadingMoreHistory, setLoadingMoreHistory] = useState(false);

  const updateAtTop = useCallback(() => {
    const term = termRef.current;
    if (!term) return;
    const buf = term.buffer.active;
    const next = buf.type === "normal" && buf.baseY > 0 && buf.viewportY === 0;
    setAtTop((prev) => (prev === next ? prev : next));
  }, [termRef]);

  const {
    fitLocalOnly,
    fitAndResize,
    setServerSize,
    resetServerSize,
    clearPendingLocalResize,
    flushPendingLocalResize,
    attachObservers,
  } = useTerminalSizing({
    sessionId: session.id,
    containerRef,
    termRef,
    fitRef,
    visibleRef,
    canAcceptInputRef,
    deferLocalResizeRef,
  });

  const cancelPendingWriteRaf = useCallback(() => {
    if (writeRafRef.current !== null) {
      window.cancelAnimationFrame(writeRafRef.current);
      writeRafRef.current = null;
    }
    snapshotChunksRef.current = [];
    pendingChunksRef.current = [];
  }, []);

  const mergeUint8Chunks = (chunks: Uint8Array[]): Uint8Array => {
    if (chunks.length === 1) {
      return chunks[0]!;
    }
    let total = 0;
    for (const c of chunks) total += c.byteLength;
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    return merged;
  };

  const flushPendingWrites = useCallback(() => {
    writeRafRef.current = null;
    const term = termRef.current;
    const chunks = pendingChunksRef.current;
    pendingChunksRef.current = [];
    if (!term || chunks.length === 0) return;

    const merged = mergeUint8Chunks(chunks);
    const totalLen = merged.byteLength;

    term.write(merged, () => {
      unackedBytesRef.current += totalLen;
      if (unackedBytesRef.current >= ACK_THRESHOLD_BYTES) {
        const ack = unackedBytesRef.current;
        unackedBytesRef.current = 0;
        harborWs.sendPtyAck(session.id, ack);
      }
    });
  }, [session.id, termRef]);

  const ensureSubscribed = useCallback(() => {
    const term = termRef.current;
    if (isStoppedRef.current || !term || unsubRef.current !== null) return;
    hydratingRef.current = false;
    snapshotBytesLeftRef.current = 0;
    snapshotChunksRef.current = [];
    snapshotExpectedSizeRef.current = null;
    unackedBytesRef.current = 0;
    cancelPendingWriteRaf();

    const rawUnsub = harborWs.subscribeSession(
      session.id,
      (chunk) => {
        if (hydratingRef.current) {
          if (snapshotBytesLeftRef.current > 0) {
            const take = Math.min(chunk.byteLength, snapshotBytesLeftRef.current);
            if (take > 0) {
              snapshotChunksRef.current.push(new Uint8Array(chunk.subarray(0, take)));
              snapshotBytesLeftRef.current -= take;
            }
            if (take < chunk.byteLength) {
              pendingChunksRef.current.push(new Uint8Array(chunk.subarray(take)));
            }
            if (snapshotBytesLeftRef.current === 0) {
              const snapChunks = snapshotChunksRef.current;
              snapshotChunksRef.current = [];
              const snapSize = snapshotExpectedSizeRef.current;
              snapshotExpectedSizeRef.current = null;
              const merged = mergeUint8Chunks(snapChunks);
              if (snapSize && (term.cols !== snapSize.cols || term.rows !== snapSize.rows)) {
                term.resize(snapSize.cols, snapSize.rows);
              }
              term.reset();
              term.write(merged, () => {
                hydratingRef.current = false;
                setLoadingMoreHistory(false);
                refreshTerminalRenderer(term);
                if (visibleRef.current) {
                  fitAndResize(false, true);
                }
                if (scrollAnchorRef.current) {
                  const anchor = scrollAnchorRef.current;
                  scrollAnchorRef.current = null;
                  const added = Math.max(0, term.buffer.active.length - anchor.oldBufferLength);
                  term.scrollToLine(anchor.oldViewportY + added);
                }
                updateAtTop();
                if (pendingChunksRef.current.length > 0 && writeRafRef.current === null) {
                  writeRafRef.current = window.requestAnimationFrame(flushPendingWrites);
                }
              });
            }
            return;
          }
          // Live delta arrived while atomic snapshot write is still finalizing in xterm's queue.
          pendingChunksRef.current.push(new Uint8Array(chunk));
          return;
        }
        flushPendingLocalResize();
        // Store a defensive copy since callers reuse frame slices.
        pendingChunksRef.current.push(new Uint8Array(chunk));
        if (writeRafRef.current === null) {
          writeRafRef.current = window.requestAnimationFrame(flushPendingWrites);
        }
      },
      (sync) => {
        cancelPendingWriteRaf();
        setServerSize(sync.cols, sync.rows);
        if (sync.kind === "snapshot" && sync.reset) {
          clearPendingLocalResize();
          if (sawInitialSyncRef.current && !scrollAnchorRef.current) {
            deferLocalResizeRef.current = true;
          }
          sawInitialSyncRef.current = true;
          unackedBytesRef.current = 0;
          snapshotBytesLeftRef.current = sync.snapshot_bytes;
          snapshotChunksRef.current = [];
          snapshotExpectedSizeRef.current =
            sync.cols > 0 && sync.rows > 0 ? { cols: sync.cols, rows: sync.rows } : null;
          setHistoryMeta({
            snapshotRows: sync.snapshot_rows,
            totalRows: sync.total_rows,
            truncated: sync.truncated_history,
          });
          if (sync.snapshot_bytes === 0) {
            hydratingRef.current = false;
            snapshotExpectedSizeRef.current = null;
            scrollAnchorRef.current = null;
            setLoadingMoreHistory(false);
            if (
              sync.cols > 0 &&
              sync.rows > 0 &&
              (term.cols !== sync.cols || term.rows !== sync.rows)
            ) {
              term.resize(sync.cols, sync.rows);
            }
            term.reset();
            term.write("\x1b[?25h");
            refreshTerminalRenderer(term);
            if (visibleRef.current) {
              fitAndResize(false, true);
            }
            updateAtTop();
          } else {
            hydratingRef.current = true;
          }
        } else {
          sawInitialSyncRef.current = true;
          flushPendingLocalResize();
          hydratingRef.current = false;
          snapshotBytesLeftRef.current = 0;
          snapshotExpectedSizeRef.current = null;
          scrollAnchorRef.current = null;
          setLoadingMoreHistory(false);
          if (sync.reset) {
            setHistoryMeta(null);
            setAtTop(false);
            term.reset();
            term.write("\x1b[?25h");
          }
          if (visibleRef.current) {
            fitAndResize(false, true);
          }
          updateAtTop();
        }
      },
    );
    unsubRef.current = () => {
      cancelPendingWriteRaf();
      sawInitialSyncRef.current = false;
      hydratingRef.current = false;
      snapshotBytesLeftRef.current = 0;
      snapshotChunksRef.current = [];
      snapshotExpectedSizeRef.current = null;
      scrollAnchorRef.current = null;
      setLoadingMoreHistory(false);
      setHistoryMeta(null);
      setAtTop(false);
      unackedBytesRef.current = 0;
      resetServerSize();
      rawUnsub();
    };
  }, [
    session.id,
    termRef,
    visibleRef,
    cancelPendingWriteRaf,
    flushPendingWrites,
    setServerSize,
    resetServerSize,
    clearPendingLocalResize,
    flushPendingLocalResize,
    fitAndResize,
    updateAtTop,
  ]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const app = appearanceRef.current;
    const links = createTerminalLinkController({
      sessionRef,
      onFocusRef,
      onOpenFileLinkRef,
      setLinkHint: onLinkHint,
    });

    const term = new Terminal({
      cursorBlink: app.terminalCursorBlink,
      cursorStyle: app.terminalCursorStyle,
      fontFamily: app.terminalFontFamily,
      fontSize: app.terminalFontSize,
      lineHeight: app.terminalLineHeight,
      letterSpacing: app.terminalLetterSpacing,
      fontWeight: "400",
      fontWeightBold: "700",
      rescaleOverlappingGlyphs: true,
      scrollback: 10000,
      macOptionIsMeta: true,
      customGlyphs: true,
      allowProposedApi: true,
      theme: resolveEffectiveTerminalXtermTheme(app),
      linkHandler: links.linkHandler,
    });

    const fit = new FitAddon();
    const search = new SearchAddon();
    const unicode11 = new Unicode11Addon();
    term.loadAddon(fit);
    term.loadAddon(search);
    term.loadAddon(unicode11);
    term.unicode.activeVersion = "11";
    term.open(el);

    const detachLinks = links.attachToTerminal(term, el, session.id);
    const releaseIme = containTerminalIme(el);

    termRef.current = term;
    fitRef.current = fit;
    searchRef.current = search;

    const searchResultsDisp = search.onDidChangeResults(onSearchResults);

    // Write-only OSC 52 clipboard support (never expose clipboard read to PTY apps)
    const osc52Disp = term.parser.registerOscHandler(52, (data) => {
      const sep = data.indexOf(";");
      if (sep === -1) return false;
      const payload = data.slice(sep + 1);
      if (!payload || payload === "?") return true;
      try {
        const bin = atob(payload);
        const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
        const text = new TextDecoder().decode(bytes);
        void navigator.clipboard?.writeText(text).catch(() => {});
      } catch {
        // ignore invalid base64 payloads
      }
      return true;
    });

    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== "keydown") return true;
      const lower = ev.key.toLowerCase();
      if (
        (ev.metaKey && !ev.ctrlKey && lower === "f") ||
        (ev.ctrlKey && ev.shiftKey && lower === "f")
      ) {
        ev.preventDefault();
        onOpenSearch();
        return false;
      }
      if (ev.key === "Enter" && ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        ev.preventDefault();
        if (canAcceptInputRef.current) {
          harborWs.sendPtyInput(session.id, "\x1b\r", sessionRef.current.facts.generation);
        }
        return false;
      }
      if (ev.ctrlKey && ev.shiftKey && lower === "c" && term.hasSelection()) {
        ev.preventDefault();
        void navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
        return false;
      }
      if (ev.ctrlKey && ev.shiftKey && lower === "v") {
        ev.preventDefault();
        if (canAcceptInputRef.current) {
          void navigator.clipboard
            ?.readText()
            .then((txt) => {
              if (txt && canAcceptInputRef.current) {
                harborWs.sendPtyInput(
                  session.id,
                  `\x1b[200~${txt}\x1b[201~`,
                  sessionRef.current.facts.generation,
                );
              }
            })
            .catch(() => {});
        }
        return false;
      }
      if (shouldBypassTerminalKeyEvent(ev)) {
        return false;
      }
      return true;
    });

    const termWin = window as Window & {
      __HARBOR_TERM_READERS__?: Map<string, () => string>;
      __HARBOR_TERM_SIZES__?: Map<string, () => { cols: number; rows: number }>;
    };
    const readers = (termWin.__HARBOR_TERM_READERS__ ??= new Map());
    const sizes = (termWin.__HARBOR_TERM_SIZES__ ??= new Map());
    readers.set(session.id, () => {
      const buf = term.buffer.active;
      const lines: string[] = [];
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        if (line) lines.push(line.translateToString(true));
      }
      return lines.join("\n");
    });
    sizes.set(session.id, () => ({ cols: term.cols, rows: term.rows }));

    const inputErrorUnsub = harborWs.onControl((evt) => {
      if (evt.type === "pty_input_error" && evt.session_id === session.id) {
        onShowTempToast(evt.message);
      }
    });
    const inputWarnUnsub = harborWs.onInputWarning((sid, msg) => {
      if (sid === session.id) {
        onShowTempToast(msg);
      }
    });

    const dataDisposable = term.onData((input) => {
      if (!canAcceptInputRef.current) return;
      // Only suppress query auto-replies while hydrating a Shadow VT snapshot.
      if (hydratingRef.current && TERMINAL_QUERY_REPLY_RE.test(input)) {
        return;
      }
      harborWs.sendPtyInput(session.id, input, sessionRef.current.facts.generation);
    });

    const keyDisposable = term.onKey(() => {
      onUserInputRef.current?.(session.id);
    });

    const scrollDisposable = term.onScroll(() => {
      updateAtTop();
    });
    const wsStatusUnsub = harborWs.onStatus((ok) => {
      if (!ok) {
        scrollAnchorRef.current = null;
        setLoadingMoreHistory(false);
      }
    });

    const selectionDisposable = term.onSelectionChange(() => {
      if (!appearanceRef.current.copyOnSelect) return;
      if (term.hasSelection()) {
        const text = term.getSelection();
        if (text) {
          void navigator.clipboard?.writeText(text).catch(() => {});
        }
      }
    });

    const detachObservers = attachObservers(el, () => {
      const currTerm = termRef.current;
      if (currTerm) {
        acquireWebgl(
          session.id,
          currTerm,
          appearanceRef.current.terminalLigatures ? "dom" : appearanceRef.current.terminalRenderer,
        );
      }
    });

    return () => {
      detachObservers();
      readers.delete(session.id);
      sizes.delete(session.id);
      inputErrorUnsub();
      inputWarnUnsub();
      wsStatusUnsub();
      releaseWebgl(session.id);
      detachLinks();
      releaseIme();
      scrollDisposable.dispose();
      selectionDisposable.dispose();
      dataDisposable.dispose();
      keyDisposable.dispose();
      searchResultsDisp.dispose();
      osc52Disp.dispose();
      searchRef.current = null;
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [
    session.id,
    containerRef,
    termRef,
    fitRef,
    searchRef,
    appearanceRef,
    sessionRef,
    onFocusRef,
    onUserInputRef,
    onOpenFileLinkRef,
    attachObservers,
    onOpenSearch,
    onSearchResults,
    onLinkHint,
    onShowTempToast,
    updateAtTop,
  ]);

  // A restart reuses the session ID, not the PTY stream. Keep xterm and its
  // scrollback across runs, but release the old receiver even in a hidden pane.
  useEffect(() => () => {
    unsubRef.current?.();
    unsubRef.current = null;
  }, [session.id, session.created_at, isStopped]);

  // Fit BEFORE subscribing on visibility so alt-screen TUIs replay & attach cleanly without focus churn.
  useEffect(() => {
    const el = containerRef.current;
    if (!visible) {
      const vp = el?.querySelector<HTMLElement>(".xterm-viewport");
      if (vp) {
        savedScrollTopRef.current = vp.scrollTop;
      }
      markWebglHidden(session.id);
      return;
    }

    if (termRef.current) {
      acquireWebgl(
        session.id,
        termRef.current,
        appearanceRef.current.terminalLigatures ? "dom" : appearanceRef.current.terminalRenderer,
      );
    }

    let cancelled = false;
    const attach = () => {
      if (cancelled) return;
      const runAttach = () => {
        if (cancelled) return;
        const firstAttach = unsubRef.current === null;
        if (firstAttach) {
          fitLocalOnly();
        } else {
          if (termRef.current) {
            refreshTerminalRenderer(termRef.current);
          }
          fitAndResize(false, false);
        }
        ensureSubscribed();
        if (savedScrollTopRef.current !== null && containerRef.current) {
          const vp = containerRef.current.querySelector<HTMLElement>(".xterm-viewport");
          if (vp) {
            vp.scrollTop = savedScrollTopRef.current;
          }
          savedScrollTopRef.current = null;
        }
        if (focusedRef.current && !selectHasBlockingOverlay(useOverlayStore.getState())) {
          termRef.current?.focus();
        }
      };

      const node = containerRef.current;
      if (!node || node.offsetWidth === 0 || node.offsetHeight === 0) return;

      const fontsReady =
        typeof document !== "undefined" && document.fonts?.ready ? document.fonts.ready : null;
      if (unsubRef.current === null && fontsReady) {
        void fontsReady.then(runAttach);
      } else {
        runAttach();
      }
    };

    if (el && el.offsetWidth > 0 && el.offsetHeight > 0) {
      attach();
      return () => {
        cancelled = true;
      };
    }

    const rafId = window.requestAnimationFrame(() => {
      attach();
    });

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
    };
  }, [
    visible,
    isStopped,
    session.id,
    session.created_at,
    containerRef,
    termRef,
    appearanceRef,
    focusedRef,
    fitLocalOnly,
    fitAndResize,
    ensureSubscribed,
  ]);

  // Split visible & focus effect so tab focus changes never resend SIGWINCH.
  useEffect(() => {
    if (visible && focused) {
      harborWs.sendFocusSession(session.id);
      if (!selectHasBlockingOverlay(useOverlayStore.getState())) {
        termRef.current?.focus();
      }
    }
  }, [visible, focused, session.id, termRef]);

  // Live-update typography, cursor, theme & renderer without dropping PTY scrollback.
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontFamily = appearance.terminalFontFamily;
    term.options.fontSize = appearance.terminalFontSize;
    term.options.lineHeight = appearance.terminalLineHeight;
    term.options.letterSpacing = appearance.terminalLetterSpacing;
    term.options.cursorStyle = appearance.terminalCursorStyle;
    term.options.cursorBlink = appearance.terminalCursorBlink;
    term.options.theme = resolveEffectiveTerminalXtermTheme(appearance);
    if (visibleRef.current) {
      acquireWebgl(
        session.id,
        term,
        appearance.terminalLigatures ? "dom" : appearance.terminalRenderer,
      );
      fitAndResize(true, false);
    }
  }, [
    session.id,
    appearance.terminalFontFamily,
    appearance.terminalFontSize,
    appearance.terminalLineHeight,
    appearance.terminalLetterSpacing,
    appearance.terminalPadding,
    appearance.terminalLigatures,
    appearance.terminalCursorStyle,
    appearance.terminalCursorBlink,
    appearance.terminalRenderer,
    appearance.terminalTheme,
    appearance.terminalCustomBg,
    appearance.terminalCustomCursor,
    appearance.uiZoom,
    termRef,
    visibleRef,
    fitAndResize,
  ]);

  const loadMoreHistory = useCallback(() => {
    const term = termRef.current;
    if (
      loadingMoreHistory ||
      isStoppedRef.current ||
      !term ||
      !historyMeta ||
      !historyMeta.truncated
    ) {
      return;
    }
    const targetCeiling = Math.min(MAX_INLINE_HISTORY_ROWS, historyMeta.totalRows);
    if (historyMeta.snapshotRows >= targetCeiling) {
      return;
    }
    const nextMaxRows = Math.min(
      targetCeiling,
      historyMeta.snapshotRows + HISTORY_EXPAND_STEP_ROWS,
    );
    scrollAnchorRef.current = {
      oldBufferLength: term.buffer.active.length,
      oldViewportY: term.buffer.active.viewportY,
    };
    if (harborWs.requestExpandedSnapshot(session.id, nextMaxRows)) {
      setLoadingMoreHistory(true);
    } else {
      scrollAnchorRef.current = null;
    }
  }, [session.id, termRef, loadingMoreHistory, historyMeta]);

  return {
    historyBanner: historyMeta
      ? ({
          ...historyMeta,
          atTop,
          loading: loadingMoreHistory,
        } satisfies TerminalHistoryBannerState)
      : null,
    loadMoreHistory,
  };
}
