interface AgentPresetIconProps {
  presetId?: string | null;
  size?: number;
  className?: string;
}

export function AgentPresetIcon({
  presetId,
  size = 13,
  className,
}: AgentPresetIconProps) {
  const id = (presetId || "shell").toLowerCase();

  if (id === "claude-code" || id === "claude") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        className={className}
        data-preset-icon="claude-code"
        style={{ color: "#d98a54", flexShrink: 0 }}
        aria-hidden="true"
      >
        <path
          d="M8 1.6v12.8M1.6 8h12.8M3.45 3.45l9.1 9.1M12.55 3.45l-9.1 9.1"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
        />
        <circle cx="8" cy="8" r="1.6" fill="var(--bg-panel)" stroke="currentColor" strokeWidth="1.2" />
      </svg>
    );
  }

  if (id === "codex") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        className={className}
        data-preset-icon="codex"
        style={{ color: "#7cc9a6", flexShrink: 0 }}
        aria-hidden="true"
      >
        <path
          d="M8 1.7l5.4 3.1v6.4L8 14.3l-5.4-3.1V4.8L8 1.7z"
          fill="currentColor"
          fillOpacity="0.14"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinejoin="round"
        />
        <path
          d="M5.6 6.2l2.2 1.8-2.2 1.8M8.4 9.8h2.2"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  if (id === "agy") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        className={className}
        data-preset-icon="agy"
        style={{ color: "#7ab3e8", flexShrink: 0 }}
        aria-hidden="true"
      >
        <path
          d="M8 2L13.4 13H2.6L8 2z"
          fill="currentColor"
          fillOpacity="0.14"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinejoin="round"
        />
        <circle cx="8" cy="9.2" r="1.5" fill="currentColor" />
      </svg>
    );
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
      data-preset-icon="shell"
      style={{ color: "var(--text-secondary)", flexShrink: 0 }}
      aria-hidden="true"
    >
      <path
        d="M3.4 4.8L7.2 8l-3.8 3.2M8.2 11.4h4.4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
