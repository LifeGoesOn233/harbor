import { WebLinksAddon } from "@xterm/addon-web-links";
import type { ILink, ITerminalOptions, Terminal } from "@xterm/xterm";
import type { MutableRefObject } from "react";
import { canOpenOwnedPath, openOwnedPath } from "../api/desktopPaths";
import type { SessionSummary } from "../generated";
import {
  findPlainFileLinksInLine,
  type ParsedFileLink,
  parseFileUri,
  resolveSessionFileLink,
} from "../utils/terminalLinks";

const LINK_MOD_HINT =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform)
    ? "Cmd+Click"
    : "Ctrl+Click";

interface LinkControllerArgs {
  sessionRef: MutableRefObject<SessionSummary>;
  onFocusRef: MutableRefObject<(sessionId: string) => void>;
  onOpenFileLinkRef: MutableRefObject<
    | ((
        session: SessionSummary,
        relPath: string,
        opts?: { startLine?: number; endLine?: number },
      ) => void)
    | undefined
  >;
  setLinkHint: (hint: string | null) => void;
}

/**
 * Encapsulates OSC 8 links, WebLinksAddon URLs, workspace plain-text file links,
 * link activation deduplication, and TUI mouse-tracking Ctrl/Cmd+Click suppression.
 */
export function createTerminalLinkController({
  sessionRef,
  onFocusRef,
  onOpenFileLinkRef,
  setLinkHint,
}: LinkControllerArgs) {
  let hoveredLink = false;
  let reservedLinkPress = false;
  let activeTerm: Terminal | null = null;
  const handledLinkEvents = new WeakSet<Event>();
  let lastLinkActivateAt = 0;
  let lastLinkActivateKey = "";

  const showHoveredLink = (hint: string | null) => {
    hoveredLink = Boolean(hint);
    setLinkHint(hint);
  };

  const formatLinkHint = (parsed: ParsedFileLink): string | null => {
    const resolved = resolveSessionFileLink(parsed, sessionRef.current);
    if (!resolved) return null;
    if (resolved.kind === "workspace") {
      const lineSuffix = resolved.startLine
        ? `#L${resolved.startLine}${resolved.endLine ? `-L${resolved.endLine}` : ""}`
        : "";
      return `${LINK_MOD_HINT} to open ${resolved.relPath}${lineSuffix}`;
    }
    return canOpenOwnedPath(sessionRef.current.node.kind)
      ? `${LINK_MOD_HINT} to open ${resolved.absPath}`
      : null;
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

  const claimLinkEvent = (event: MouseEvent, dedupeKey: string): boolean => {
    if (event.button !== 0 || !(event.ctrlKey || event.metaKey)) return false;
    if (activeTerm && activeTerm.modes.mouseTrackingMode !== "none" && !reservedLinkPress) {
      return false;
    }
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

  const linkHandler: ITerminalOptions["linkHandler"] = {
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
  };

  const attachToTerminal = (term: Terminal, mountEl: HTMLElement, sessionId: string) => {
    activeTerm = term;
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

    // The linkifier records the press on the screen, then xterm's outer element
    // forwards it to the PTY and subscribes to document mouseup. Claim only the
    // link gesture between those listeners, leaving the linkifier's release intact.
    const screen = mountEl.querySelector<HTMLElement>(".xterm-screen");
    const reserveLinkPress = (event: MouseEvent) => {
      reservedLinkPress =
        hoveredLink &&
        term.modes.mouseTrackingMode !== "none" &&
        event.button === 0 &&
        event.buttons === 1 &&
        (event.ctrlKey || event.metaKey);
      if (reservedLinkPress) {
        event.preventDefault();
        event.stopPropagation();
        onFocusRef.current(sessionId);
        term.focus();
      }
    };
    screen?.addEventListener("mousedown", reserveLinkPress);

    return () => {
      screen?.removeEventListener("mousedown", reserveLinkPress);
      fileLinkProviderDisp.dispose();
      activeTerm = null;
      setLinkHint(null);
    };
  };

  return { linkHandler, attachToTerminal };
}
