import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon, type ISearchResultChangeEvent } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal, type ILink } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { ChevronDown, ChevronUp, ClipboardPaste, Columns2, Copy, Download, Eraser, Play, RotateCcw, Rows2, Search, Trash2, X } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  getDroppedFilePath,
  harborApi,
  harborWs,
} from "../api/client";
import { canOpenOwnedPath, desktopOwnsPaths, openOwnedPath } from "../api/desktopPaths";
import { acquireWebgl, markWebglHidden, releaseWebgl } from "../api/webglPool";
import type { SessionSummary } from "../generated";
import {
  resolveEffectiveTerminalXtermTheme,
  type AppearanceSettings,
} from "../utils/appearance";
import {
  findPlainFileLinksInLine,
  type ParsedFileLink,
  parseFileUri,
  resolveSessionFileLink,
} from "../utils/terminalLinks";
import { MenuAction, ViewportContextMenu } from "./ViewportContextMenu";
import { containTerminalIme } from "../utils/terminalIme";
import { fitTerminalSafely } from "../utils/terminalFit";
import { shouldBypassTerminalKeyEvent } from "../utils/shortcuts";
import { displayState, sessionExitCode } from "../utils/sessionStatus";
import { selectHasBlockingOverlay, useOverlayStore } from "../stores/overlayStore";
import { getTerminalTheme } from "../utils/terminalThemes";

interface TerminalPaneProps {
  session: SessionSummary;
  visible: boolean;
  focused: boolean;
  appearance: AppearanceSettings;
  canResume?: boolean;
  searchTriggerSeq?: number;
  onFocus: (sessionId: string) => void;
  onUserInput?: (sessionId: string) => void;
  onRestart: (session: SessionSummary, resume?: boolean) => void;
  onDelete: (sessionId: string) => void;
  onSplitWithDirection?: (sessionId: string, dir: "horizontal" | "vertical") => void;
  onOpenFileLink?: (
    session: SessionSummary,
    relPath: string,
    opts?: { startLine?: number; endLine?: number },
  ) => void;
}

function shellQuotePath(rawPath: string): string {
  if (/^[A-Za-z0-9_./:~@-]+$/.test(rawPath)) {
    return rawPath;
  }
  return `'${rawPath.replaceAll("'", "'\\''")}'`;
}

// Matches terminal query responses auto-emitted during buffered replay (e.g. DSR/DECRPM/OSC 10-11)
const TERMINAL_QUERY_REPLY_RE = /^\x1b(\[[?>0-9;]*([cRn]|\$y)|\](10|11);)/;

const LINK_MOD_HINT =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform)
    ? "Cmd+Click"
    : "Ctrl+Click";

export const TerminalPane = memo(function TerminalPane({
  session,
  visible,
  focused,
  appearance,
  canResume,
  searchTriggerSeq,
  onFocus,
  onUserInput,
  onRestart,
  onDelete,
  onSplitWithDirection,
  onOpenFileLink,
}: TerminalPaneProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const appearanceRef = useRef(appearance);
  appearanceRef.current = appearance;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const onOpenFileLinkRef = useRef(onOpenFileLink);
  onOpenFileLinkRef.current = onOpenFileLink;
  const onFocusRef = useRef(onFocus);
  onFocusRef.current = onFocus;
  const onUserInputRef = useRef(onUserInput);
  onUserInputRef.current = onUserInput;
  const onSplitWithDirectionRef = useRef(onSplitWithDirection);
  onSplitWithDirectionRef.current = onSplitWithDirection;

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const [searchRegex, setSearchRegex] = useState(false);
  const [searchResult, setSearchResult] = useState<ISearchResultChangeEvent | null>(null);
  const [linkHint, setLinkHint] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const lastSearchTriggerRef = useRef(0);
  const toastTimerRef = useRef<number | null>(null);

  const showTempToast = useCallback((msg: string) => {
    setLinkHint(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setLinkHint((curr) => (curr === msg ? null : curr));
    }, 2400);
  }, []);

  const openSearch = useCallback(() => {
    setSearchOpen(true);
    window.setTimeout(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    }, 0);
  }, []);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchResult(null);
    searchRef.current?.clearDecorations();
    termRef.current?.focus();
  }, []);

  const runSearch = useCallback(
    (direction: "next" | "prev", incremental = false) => {
      const addon = searchRef.current;
      if (!addon) return;
      if (!searchQuery) {
        addon.clearDecorations();
        setSearchResult(null);
        return;
      }
      const opts = {
        caseSensitive: searchCaseSensitive,
        regex: searchRegex,
        incremental,
        decorations: getTerminalTheme(appearanceRef.current.terminalTheme).searchDecorations,
      };
      const found =
        direction === "prev"
          ? addon.findPrevious(searchQuery, opts)
          : addon.findNext(searchQuery, opts);
      if (!found) {
        setSearchResult({ resultIndex: -1, resultCount: 0 });
      }
    },
    [searchQuery, searchCaseSensitive, searchRegex],
  );

  const isStopped = session.facts.process === "stopped";
  const exitCode = sessionExitCode(session);
  const isStoppedRef = useRef(isStopped);
  isStoppedRef.current = isStopped;

  const lastSentSizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const resizeTimerRef = useRef<number | null>(null);
  const ptyResizeTimerRef = useRef<number | null>(null);
  const resizeRafRef = useRef<number | null>(null);
  const unsubRef = useRef<(() => void) | null>(null);
  const replayBytesRemainingRef = useRef(0);
  const replayWriteInFlightRef = useRef(0);
  const savedScrollTopRef = useRef<number | null>(null);

  const fitAndResize = useCallback(
    (forceRefresh = false, immediateBackendResize = false) => {
      const el = containerRef.current;
      const fit = fitRef.current;
      const term = termRef.current;
      if (!visibleRef.current || !el || !fit || !term) return;
      if (el.offsetWidth === 0 || el.offsetHeight === 0) return;

      try {
        // Cancel any stale pending resize target before measuring the current viewport.
        if (ptyResizeTimerRef.current !== null) {
          window.clearTimeout(ptyResizeTimerRef.current);
          ptyResizeTimerRef.current = null;
        }
        const fitted = fitTerminalSafely(term, fit, el);
        if (!fitted) return;
        const last = lastSentSizeRef.current;
        const sizeChanged = !last || last.cols !== fitted.cols || last.rows !== fitted.rows;

        if (!last || immediateBackendResize) {
          if (immediateBackendResize || sizeChanged) {
            lastSentSizeRef.current = { cols: fitted.cols, rows: fitted.rows };
            harborWs.sendPtyResize(session.id, fitted.cols, fitted.rows);
          }
        } else if (sizeChanged) {
          // Debounce backend SIGWINCH on continuous drag resizes and read live term size when firing.
          ptyResizeTimerRef.current = window.setTimeout(() => {
            ptyResizeTimerRef.current = null;
            const liveTerm = termRef.current;
            if (!liveTerm || !visibleRef.current) return;
            const targetCols = liveTerm.cols;
            const targetRows = liveTerm.rows;
            const prevSent = lastSentSizeRef.current;
            if (!prevSent || prevSent.cols !== targetCols || prevSent.rows !== targetRows) {
              lastSentSizeRef.current = { cols: targetCols, rows: targetRows };
              harborWs.sendPtyResize(session.id, targetCols, targetRows);
            }
          }, 100);
        }

        if (forceRefresh) {
          term.refresh(0, Math.max(0, term.rows - 1));
        }
      } catch {
        // ignore transient fit errors while container is hidden
      }
    },
    [session.id],
  );

  const ensureSubscribed = useCallback(() => {
    const term = termRef.current;
    if (isStoppedRef.current || !term || unsubRef.current !== null) return;
    replayBytesRemainingRef.current = 0;
    replayWriteInFlightRef.current = 0;
    const rawUnsub = harborWs.subscribeSession(
      session.id,
      (chunk) => {
        if (replayBytesRemainingRef.current > 0) {
          const snapLen = Math.min(chunk.length, replayBytesRemainingRef.current);
          replayBytesRemainingRef.current -= snapLen;
          replayWriteInFlightRef.current += 1;
          term.write(chunk.subarray(0, snapLen), () => {
            replayWriteInFlightRef.current = Math.max(0, replayWriteInFlightRef.current - 1);
          });
          if (snapLen < chunk.length) {
            term.write(chunk.subarray(snapLen));
          }
          return;
        }
        term.write(chunk);
      },
      (sync) => {
        if (sync.reset) {
          term.reset();
        }
        replayBytesRemainingRef.current = sync.already_attached
          ? Math.max(0, sync.end_offset - sync.start_offset)
          : 0;
      },
    );
    unsubRef.current = () => {
      replayBytesRemainingRef.current = 0;
      replayWriteInFlightRef.current = 0;
      rawUnsub();
    };
  }, [session.id]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const app = appearanceRef.current;

    const formatLinkHint = (parsed: ParsedFileLink): string | null => {
      const resolved = resolveSessionFileLink(parsed, sessionRef.current);
      if (!resolved) return null;
      if (resolved.kind === "workspace") {
        const lineSuffix = resolved.startLine
          ? `#L${resolved.startLine}${resolved.endLine ? `-L${resolved.endLine}` : ""}`
          : "";
        return `${LINK_MOD_HINT} to open ${resolved.relPath}${lineSuffix}`;
      }
      return canOpenOwnedPath(sessionRef.current.node.kind) ? `${LINK_MOD_HINT} to open ${resolved.absPath}` : null;
    };

    const activateFileLink = (parsed: ParsedFileLink) => {
      const resolved = resolveSessionFileLink(parsed, sessionRef.current);
      if (!resolved) return;
      if (resolved.kind === "workspace") {
        onOpenFileLinkRef.current?.(sessionRef.current, resolved.relPath, {
          startLine: resolved.startLine,
          endLine: resolved.endLine,
        });
      } else {
        openOwnedPath(sessionRef.current.node.kind, resolved.absPath);
      }
    };

    let hoveredLink = false;
    let reservedLinkPress = false;
    const showHoveredLink = (hint: string | null) => {
      hoveredLink = Boolean(hint);
      setLinkHint(hint);
    };
    const handledLinkEvents = new WeakSet<Event>();
    let lastLinkActivateAt = 0;
    let lastLinkActivateKey = "";
    const claimLinkEvent = (event: MouseEvent, dedupeKey: string): boolean => {
      if (event.button !== 0 || !(event.ctrlKey || event.metaKey)) return false;
      if (term.modes.mouseTrackingMode !== "none" && !reservedLinkPress) return false;
      if (handledLinkEvents.has(event)) return false;
      const now = performance.now();
      if (dedupeKey && dedupeKey === lastLinkActivateKey && now - lastLinkActivateAt < 180) {
        return false;
      }
      handledLinkEvents.add(event);
      lastLinkActivateAt = now;
      lastLinkActivateKey = dedupeKey;
      event.preventDefault();
      // xterm ends drag selection on document mouseup. Let the release bubble;
      // claimLinkEvent already deduplicates activation independently.
      return true;
    };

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
      linkHandler: {
        allowNonHttpProtocols: true,
        activate: (event, uri) => {
          if (!claimLinkEvent(event, uri)) return;
          if (/^https?:\/\//i.test(uri)) {
            window.open(uri, "_blank", "noopener,noreferrer");
            return;
          }
          if (/^file:\/\//i.test(uri)) {
            const parsed = parseFileUri(uri);
            if (parsed) activateFileLink(parsed);
          }
        },
        hover: (_event, uri) => {
          if (/^https?:\/\//i.test(uri)) {
            showHoveredLink(`${LINK_MOD_HINT} to follow link`);
            return;
          }
          if (/^file:\/\//i.test(uri)) {
            const parsed = parseFileUri(uri);
            if (parsed) showHoveredLink(formatLinkHint(parsed));
          }
        },
        leave: () => {
          showHoveredLink(null);
        },
      },
    });

    const fit = new FitAddon();
    const search = new SearchAddon();
    const unicode11 = new Unicode11Addon();
    term.loadAddon(fit);
    term.loadAddon(search);
    term.loadAddon(unicode11);
    term.unicode.activeVersion = "11";
    term.loadAddon(
      new WebLinksAddon(
        (event, uri) => {
          if (!claimLinkEvent(event, uri)) return;
          if (/^https?:\/\//i.test(uri)) {
            window.open(uri, "_blank", "noopener,noreferrer");
          }
        },
        {
          hover: (_event, uri) => {
            if (/^https?:\/\//i.test(uri)) {
              showHoveredLink(`${LINK_MOD_HINT} to follow link`);
            }
          },
          leave: () => {
            showHoveredLink(null);
          },
        },
      ),
    );
    const fileLinkProviderDisp = term.registerLinkProvider({
      provideLinks(bufferLineNumber, callback) {
        const line = term.buffer.active.getLine(bufferLineNumber - 1);
        if (!line) {
          callback(undefined);
          return;
        }
        let lineText = "";
        const charStartCol: number[] = [];
        const charEndCol: number[] = [];
        for (let col = 0; col < line.length; col++) {
          const cell = line.getCell(col);
          if (!cell) continue;
          const width = cell.getWidth();
          if (width === 0) continue;
          const chars = cell.getChars() || " ";
          for (let k = 0; k < chars.length; k++) {
            charStartCol.push(col + 1);
            charEndCol.push(col + width);
          }
          lineText += chars;
        }
        const trimmedLen = lineText.trimEnd().length;
        if (trimmedLen === 0) {
          callback(undefined);
          return;
        }
        const matches = findPlainFileLinksInLine(lineText.slice(0, trimmedLen));
        const links: ILink[] = [];
        for (const match of matches) {
          const resolved = resolveSessionFileLink(match.link, sessionRef.current);
          if (!resolved) continue;
          const startX = charStartCol[match.startIndex];
          const endX = charEndCol[match.endIndex - 1];
          if (!startX || !endX) continue;
          const hint = formatLinkHint(match.link);
          links.push({
            range: {
              start: { x: startX, y: bufferLineNumber },
              end: { x: endX, y: bufferLineNumber },
            },
            text: match.text,
            decorations: { pointerCursor: true, underline: true },
            activate: (event) => {
              if (!claimLinkEvent(event, `${match.link.rawPath}:${match.link.startLine ?? ""}`)) {
                return;
              }
              activateFileLink(match.link);
            },
            hover: () => {
              if (hint) showHoveredLink(hint);
            },
            leave: () => {
              showHoveredLink(null);
            },
          });
        }
        callback(links.length > 0 ? links : undefined);
      },
    });
    term.open(el);
    // The linkifier records the press on the screen, then xterm's outer element
    // forwards it to the PTY and subscribes to document mouseup. Claim only the
    // link gesture between those listeners, leaving the linkifier's release intact.
    const screen = el.querySelector<HTMLElement>(".xterm-screen");
    const reserveLinkPress = (event: MouseEvent) => {
      reservedLinkPress = hoveredLink && term.modes.mouseTrackingMode !== "none" &&
        event.button === 0 && event.buttons === 1 && (event.ctrlKey || event.metaKey);
      if (reservedLinkPress) {
        event.preventDefault();
        event.stopPropagation();
        onFocusRef.current(session.id);
        term.focus();
      }
    };
    screen?.addEventListener("mousedown", reserveLinkPress);
    const releaseIme = containTerminalIme(el);

    termRef.current = term;
    fitRef.current = fit;
    searchRef.current = search;

    const searchResultsDisp = search.onDidChangeResults((res) => {
      setSearchResult(res);
    });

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
        openSearch();
        return false;
      }
      // Shift+Enter -> ESC+CR multiline newline for Claude Code / Codex / Agy / readline
      if (ev.key === "Enter" && ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        ev.preventDefault();
        if (!isStoppedRef.current) {
          harborWs.sendPtyInput(session.id, "\x1b\r", sessionRef.current.facts.generation);
        }
        return false;
      }
      // Ctrl+Shift+C copy terminal selection
      if (ev.ctrlKey && ev.shiftKey && lower === "c" && term.hasSelection()) {
        ev.preventDefault();
        void navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
        return false;
      }
      // Ctrl+Shift+V paste clipboard with bracketed paste markers
      if (ev.ctrlKey && ev.shiftKey && lower === "v") {
        ev.preventDefault();
        if (!isStoppedRef.current) {
          void navigator.clipboard
            ?.readText()
            .then((txt) => {
              if (txt) {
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
      // Let Harbor global shortcuts reach window handler without leaking bytes to PTY;
      // all bare Ctrl+A..Z keys pass straight through to tmux/readline/TUI agents.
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
        showTempToast(evt.message);
      }
    });
    const inputWarnUnsub = harborWs.onInputWarning((sid, msg) => {
      if (sid === session.id) {
        showTempToast(msg);
      }
    });

    const dataDisposable = term.onData((input) => {
      if (isStoppedRef.current) return;
      // Only suppress query auto-replies while flushing historical scrollback snapshot bytes.
      if (replayWriteInFlightRef.current > 0 && TERMINAL_QUERY_REPLY_RE.test(input)) {
        return;
      }
      harborWs.sendPtyInput(session.id, input, sessionRef.current.facts.generation);
    });

    const keyDisposable = term.onKey(() => {
      onUserInputRef.current?.(session.id);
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

    const scheduleFontRefit = () => {
      window.requestAnimationFrame(() => {
        if (!visibleRef.current) return;
        const currTerm = termRef.current;
        if (currTerm) {
          acquireWebgl(
            session.id,
            currTerm,
            appearanceRef.current.terminalLigatures ? "dom" : appearanceRef.current.terminalRenderer,
          );
        }
        fitAndResize(true, false);
      });
    };

    const fonts = typeof document !== "undefined" ? document.fonts : undefined;
    let fontsCancelled = false;
    void fonts?.ready?.then(() => {
      if (!fontsCancelled) scheduleFontRefit();
    });
    const onFontsLoaded = () => {
      if (!fontsCancelled) scheduleFontRefit();
    };
    fonts?.addEventListener?.("loadingdone", onFontsLoaded);

    let dprMedia: MediaQueryList | null = null;
    const armDprListener = () => {
      if (typeof window === "undefined" || !window.matchMedia) return;
      dprMedia = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      dprMedia.addEventListener("change", onDprChange, { once: true });
    };
    const onDprChange = () => {
      scheduleFontRefit();
      armDprListener();
    };
    armDprListener();

    const ro = new ResizeObserver(() => {
      if (!visibleRef.current) return;
      if (resizeRafRef.current !== null) {
        window.cancelAnimationFrame(resizeRafRef.current);
      }
      resizeRafRef.current = window.requestAnimationFrame(() => {
        resizeRafRef.current = null;
        fitAndResize(false, false);
      });
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current);
      }
      resizeTimerRef.current = window.setTimeout(() => {
        resizeTimerRef.current = null;
        fitAndResize(false, false);
      }, 60);
    });
    ro.observe(el);

    return () => {
      fontsCancelled = true;
      fonts?.removeEventListener?.("loadingdone", onFontsLoaded);
      dprMedia?.removeEventListener("change", onDprChange);
      if (resizeRafRef.current !== null) {
        window.cancelAnimationFrame(resizeRafRef.current);
        resizeRafRef.current = null;
      }
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = null;
      }
      if (ptyResizeTimerRef.current !== null) {
        window.clearTimeout(ptyResizeTimerRef.current);
        ptyResizeTimerRef.current = null;
      }
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
      readers.delete(session.id);
      sizes.delete(session.id);
      inputErrorUnsub();
      inputWarnUnsub();
      releaseWebgl(session.id);
      ro.disconnect();
      screen?.removeEventListener("mousedown", reserveLinkPress);
      releaseIme();
      selectionDisposable.dispose();
      dataDisposable.dispose();
      keyDisposable.dispose();
      searchResultsDisp.dispose();
      osc52Disp.dispose();
      fileLinkProviderDisp.dispose();
      setLinkHint(null);
      searchRef.current = null;
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      lastSentSizeRef.current = null;
    };
  }, [session.id, fitAndResize, openSearch, showTempToast]);

  useEffect(() => {
    if (!searchTriggerSeq || searchTriggerSeq === lastSearchTriggerRef.current) return;
    lastSearchTriggerRef.current = searchTriggerSeq;
    if (visible && focused) {
      openSearch();
    }
  }, [searchTriggerSeq, visible, focused, openSearch]);

  useEffect(() => {
    if (!searchOpen) return;
    runSearch("next", true);
  }, [searchOpen, searchQuery, searchCaseSensitive, searchRegex, runSearch]);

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

    const attach = () => {
      const firstAttach = unsubRef.current === null;
      fitAndResize(false, firstAttach);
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

    if (el && el.offsetWidth > 0 && el.offsetHeight > 0) {
      attach();
      return;
    }

    const rafId = window.requestAnimationFrame(() => {
      attach();
    });

    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [visible, isStopped, session.id, session.created_at, fitAndResize, ensureSubscribed]);

  useEffect(() => {
    if (visible && focused && !selectHasBlockingOverlay(useOverlayStore.getState())) {
      termRef.current?.focus();
    }
  }, [visible, focused]);

  // Live-update typography, cursor, theme & renderer without dropping PTY scrollback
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
    fitAndResize,
  ]);

  const handlePasteCapture = async (e: React.ClipboardEvent<HTMLDivElement>) => {
    if (isStopped) return;
    const items = e.clipboardData?.items;
    if (!items) return;
    const hasPlainText = Array.from(items).some(
      (item) => item.kind === "string" && item.type === "text/plain",
    );
    const imgItem = Array.from(items).find(
      (item) => item.kind === "file" && item.type.startsWith("image/"),
    );
    if (!imgItem || hasPlainText || !session.capabilities.paste_image) return;
    const file = imgItem.getAsFile();
    if (!file) return;
    e.preventDefault();
    e.stopPropagation();
    try {
      const saved = await harborApi.pasteSessionImage(session.id, file);
      harborWs.sendPtyInput(
        session.id,
        `${shellQuotePath(saved.path)} `,
        sessionRef.current.facts.generation,
      );
      showTempToast(`Injected screenshot: ${saved.path}`);
    } catch (err) {
      showTempToast(err instanceof Error ? err.message : "Failed to paste screenshot");
    }
  };

  const handleDropFiles = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
    if (isStopped) return;
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length === 0) return;
    const injected: string[] = [];
    for (const file of files) {
      const localPath = desktopOwnsPaths(session.node.kind) ? getDroppedFilePath(file) : null;
      if (localPath) {
        injected.push(shellQuotePath(localPath));
      } else if (file.type.startsWith("image/") && session.capabilities.paste_image) {
        try {
          const saved = await harborApi.pasteSessionImage(session.id, file);
          injected.push(shellQuotePath(saved.path));
        } catch {
          // ignore
        }
      }
    }
    if (injected.length > 0) {
      harborWs.sendPtyInput(
        session.id,
        `${injected.join(" ")} `,
        sessionRef.current.facts.generation,
      );
      showTempToast(`Injected ${injected.length} dropped path(s)`);
    }
  };

  const handleExportLog = () => {
    const term = termRef.current;
    if (!term) return;
    const buf = term.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i);
      if (line) lines.push(line.translateToString(true));
    }
    const trimmed = lines.join("\n").replace(/\n+$/, "\n");
    const blob = new Blob([trimmed], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const safeName = session.title.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-|-$/g, "");
    a.href = url;
    a.download = `${safeName || "harbor-session"}.log`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    setContextMenu(null);
    showTempToast(`Exported log (${lines.length} lines)`);
  };

  const handleContextPaste = async () => {
    setContextMenu(null);
    if (isStopped) return;
    try {
      const txt = await navigator.clipboard?.readText();
      if (txt) {
        harborWs.sendPtyInput(
          session.id,
          `\x1b[200~${txt}\x1b[201~`,
          sessionRef.current.facts.generation,
        );
        termRef.current?.focus();
      }
    } catch {
      // ignore clipboard permission errors
    }
  };

  return (
    <div
      className={`terminal-pane-wrap ${focused ? "focused" : ""}`}
      style={visible ? undefined : { visibility: "hidden", pointerEvents: "none" }}
      data-session-id={session.id}
      data-session-state={displayState(session)}
      onMouseDown={() => onFocusRef.current(session.id)}
      onPasteCapture={(e) => void handlePasteCapture(e)}
      onDragOver={(e) => {
        if (e.dataTransfer?.types.includes("Files")) {
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
          setDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setDragOver(false);
        }
      }}
      onDrop={(e) => void handleDropFiles(e)}
    >
      <div
        className={`xterm-host ${appearance.terminalLigatures ? "xterm-ligatures" : ""}`}
        onContextMenu={(e) => {
          e.preventDefault();
          onFocusRef.current(session.id);
          setContextMenu({ x: e.clientX, y: e.clientY });
        }}
      >
        <div ref={containerRef} className="xterm-mount" />
      </div>

      {dragOver && (
        <div className="term-drop-overlay">
          <div>Drop files to insert path into terminal</div>
        </div>
      )}

      {contextMenu && (
        <ViewportContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          label="Terminal Context Menu"
          onClose={() => setContextMenu(null)}
        >
          <MenuAction
            icon={Copy}
            shortcut="Ctrl+Shift+C"
            disabled={!termRef.current?.hasSelection()}
            onClick={() => {
              const sel = termRef.current?.getSelection();
              if (sel) void navigator.clipboard?.writeText(sel).catch(() => {});
              setContextMenu(null);
            }}
          >
            Copy
          </MenuAction>
          <MenuAction
            icon={ClipboardPaste}
            shortcut="Ctrl+Shift+V"
            disabled={isStopped}
            onClick={() => void handleContextPaste()}
          >
            Paste
          </MenuAction>
          <MenuAction
            icon={Eraser}
            onClick={() => {
              termRef.current?.clear();
              setContextMenu(null);
            }}
          >
            Clear Buffer
          </MenuAction>
          <MenuAction
            icon={Search}
            shortcut="Ctrl+Shift+F"
            onClick={() => {
              setContextMenu(null);
              openSearch();
            }}
          >
            Find in Terminal
          </MenuAction>
          {onSplitWithDirection && (
            <>
              <div className="term-ctx-sep" />
              <MenuAction
                icon={Columns2}
                onClick={() => {
                  setContextMenu(null);
                  onSplitWithDirectionRef.current?.(session.id, "horizontal");
                }}
              >
                Split Right (Horizontal)
              </MenuAction>
              <MenuAction
                icon={Rows2}
                onClick={() => {
                  setContextMenu(null);
                  onSplitWithDirectionRef.current?.(session.id, "vertical");
                }}
              >
                Split Down (Vertical)
              </MenuAction>
            </>
          )}
          <div className="term-ctx-sep" />
          <MenuAction icon={Download} onClick={handleExportLog}>
            Export Session Log (.log)
          </MenuAction>
        </ViewportContextMenu>
      )}

      {linkHint && <div className="term-link-hint">{linkHint}</div>}

      {searchOpen && (
        <div
          className="term-search-bar"
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <input
            ref={searchInputRef}
            className="term-search-input"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                closeSearch();
              } else if (e.key === "Enter") {
                e.preventDefault();
                runSearch(e.shiftKey ? "prev" : "next", false);
              }
            }}
            placeholder="Find in terminal…"
            aria-label="Find in terminal"
          />
          {searchQuery.length > 0 && (
            <span className="term-search-count">
              {searchResult && searchResult.resultCount > 0
                ? `${searchResult.resultIndex + 1}/${searchResult.resultCount}`
                : "0/0"}
            </span>
          )}
          <button
            type="button"
            className={`icon-btn ${searchCaseSensitive ? "active" : ""}`}
            style={{ padding: "2px 5px", fontSize: "var(--ui-text-11)", fontFamily: "var(--font-ui-detail)" }}
            onClick={() => setSearchCaseSensitive((v) => !v)}
            aria-label="Match case"
            title="Match Case"
          >
            Aa
          </button>
          <button
            type="button"
            className={`icon-btn ${searchRegex ? "active" : ""}`}
            style={{ padding: "2px 5px", fontSize: "var(--ui-text-11)", fontFamily: "var(--font-ui-detail)" }}
            onClick={() => setSearchRegex((v) => !v)}
            aria-label="Use regular expression"
            title="Regular Expression"
          >
            .*
          </button>
          <button
            type="button"
            className="icon-btn"
            style={{ padding: 2 }}
            onClick={() => runSearch("prev", false)}
            aria-label="Previous match"
            title="Previous Match (Shift+Enter)"
          >
            <ChevronUp size={13} />
          </button>
          <button
            type="button"
            className="icon-btn"
            style={{ padding: 2 }}
            onClick={() => runSearch("next", false)}
            aria-label="Next match"
            title="Next Match (Enter)"
          >
            <ChevronDown size={13} />
          </button>
          <button
            type="button"
            className="icon-btn"
            style={{ padding: 2 }}
            onClick={closeSearch}
            aria-label="Close terminal search"
            title="Close (Escape)"
          >
            <X size={13} />
          </button>
        </div>
      )}

      {session.facts.process !== "running" && (
        <div className="exited-banner">
          <span>
            {session.facts.process === "stopped"
              ? session.node.kind === "ssh"
                ? "SSH session disconnected"
                : "Session stopped"
              : session.node.kind === "ssh"
                ? `SSH disconnected${exitCode !== null ? ` (code ${exitCode}${exitCode === 255 ? " — check host/key/network" : ""})` : ""}.`
                : `Process exited${exitCode !== null ? ` (code ${exitCode})` : ""}.`}
          </span>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              className="btn-primary"
              style={{ padding: "3px 9px", fontSize: "var(--ui-text-12)" }}
              onClick={() => onRestart(session, false)}
            >
              <RotateCcw size={12} />
              {session.node.kind === "ssh" ? "Reconnect SSH" : "Restart"}
            </button>
            {canResume && (
              <button
                className="btn-ghost"
                style={{ padding: "3px 9px", fontSize: "var(--ui-text-12)" }}
                onClick={() => onRestart(session, true)}
              >
                <Play size={12} />
                Resume
              </button>
            )}
            <button
              className="btn-ghost"
              style={{ padding: "3px 9px", fontSize: "var(--ui-text-12)" }}
              onClick={() => onDelete(session.id)}
            >
              <Trash2 size={12} />
              Delete
            </button>
          </div>
        </div>
      )}
    </div>
  );
});
