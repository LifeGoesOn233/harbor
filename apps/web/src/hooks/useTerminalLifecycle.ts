import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon, type ISearchResultChangeEvent } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal } from "@xterm/xterm";
import { useCallback, useEffect, useRef, type MutableRefObject } from "react";
import { harborWs } from "../api/client";
import { acquireWebgl, markWebglHidden, releaseWebgl } from "../api/webglPool";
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

  const unsubRef = useRef<(() => void) | null>(null);
  const replayBytesRemainingRef = useRef(0);
  const replayWriteInFlightRef = useRef(0);
  const savedScrollTopRef = useRef<number | null>(null);

  const { fitAndResize, attachObservers } = useTerminalSizing({
    sessionId: session.id,
    containerRef,
    termRef,
    fitRef,
    visibleRef,
    canAcceptInputRef,
  });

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
  }, [session.id, termRef]);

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
      releaseWebgl(session.id);
      detachLinks();
      releaseIme();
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
  }, [
    visible,
    isStopped,
    session.id,
    session.created_at,
    containerRef,
    termRef,
    appearanceRef,
    focusedRef,
    fitAndResize,
    ensureSubscribed,
  ]);

  // Split visible & focus effect so tab focus changes never resend SIGWINCH.
  useEffect(() => {
    if (visible && focused && !selectHasBlockingOverlay(useOverlayStore.getState())) {
      termRef.current?.focus();
    }
  }, [visible, focused, termRef]);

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
}
