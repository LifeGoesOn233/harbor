import type { ISearchResultChangeEvent, SearchAddon } from "@xterm/addon-search";
import type { Terminal } from "@xterm/xterm";
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import type { AppearanceSettings } from "../utils/appearance";
import { getTerminalTheme } from "../utils/terminalThemes";

interface UseTerminalSearchArgs {
  searchRef: MutableRefObject<SearchAddon | null>;
  termRef: MutableRefObject<Terminal | null>;
  appearanceRef: MutableRefObject<AppearanceSettings>;
  visible: boolean;
  focused: boolean;
  searchTriggerSeq?: number;
}

export function useTerminalSearch({
  searchRef,
  termRef,
  appearanceRef,
  visible,
  focused,
  searchTriggerSeq,
}: UseTerminalSearchArgs) {
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const lastSearchTriggerRef = useRef(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const [searchRegex, setSearchRegex] = useState(false);
  const [searchResult, setSearchResult] = useState<ISearchResultChangeEvent | null>(null);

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
  }, [searchRef, termRef]);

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
    [searchRef, appearanceRef, searchQuery, searchCaseSensitive, searchRegex],
  );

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

  return {
    searchInputRef,
    searchOpen,
    searchQuery,
    searchCaseSensitive,
    searchRegex,
    searchResult,
    setSearchQuery,
    setSearchCaseSensitive,
    setSearchRegex,
    setSearchResult,
    openSearch,
    closeSearch,
    runSearch,
  };
}
