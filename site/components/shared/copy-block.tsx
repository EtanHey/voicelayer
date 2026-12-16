"use client";

import { useState, useEffect } from "react";

interface CopyBlockProps {
  text: string;
  showDollar?: boolean;
  fullWidth?: boolean;
}

export function CopyBlock({
  text,
  showDollar = false,
  fullWidth = false,
}: CopyBlockProps) {
  const [status, setStatus] = useState<"idle" | "pending" | "copied" | "failed">("idle");

  useEffect(() => {
    if (status !== "copied") return;
    const timer = setTimeout(() => setStatus("idle"), 2000);
    return () => clearTimeout(timer);
  }, [status]);

  async function handleCopy() {
    if (status === "pending") return;
    setStatus("pending");
    try {
      await navigator.clipboard.writeText(text);
      setStatus("copied");
    } catch {
      setStatus("failed");
    }
  }

  return (
    <div className={`relative ${fullWidth ? "w-full min-w-0" : "w-fit max-w-full mx-auto"}`}>
      <button
        type="button"
        aria-label={`Copy ${text}`}
        onClick={handleCopy}
        className="flex min-h-24 w-full items-center gap-2 bg-bg-card border border-border rounded-[10px] px-3 py-3 font-mono text-sm text-text-secondary cursor-pointer transition-[border-color] duration-200 hover:border-accent focus-visible:border-accent"
      >
        <code className={`text-text flex-1 text-left min-w-0 text-[13px] [overflow-wrap:anywhere] ${status === "failed" ? "invisible" : ""}`}>
          {showDollar && <span className="text-text-dim">$ </span>}
          {text}
        </code>
        <span className="w-6 h-6 flex items-center justify-center shrink-0">
          {status === "copied" ? (
            <svg
              width="16"
              height="16"
              viewBox="0 0 16 16"
              fill="none"
              stroke="var(--color-accent)"
              strokeWidth="2"
            >
              <path d="M3 8.5l3 3 7-7" />
            </svg>
          ) : (
            <svg
              width="16"
              height="16"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              className="text-text-dim hover:text-accent transition-colors"
            >
              <rect x="5" y="5" width="9" height="9" rx="1.5" />
              <path d="M5 11H3.5A1.5 1.5 0 012 9.5v-6A1.5 1.5 0 013.5 2h6A1.5 1.5 0 0111 3.5V5" />
            </svg>
          )}
        </span>
      </button>
      <div className={status === "failed"
        ? "absolute inset-y-1 left-3 right-11 flex flex-col justify-center gap-1"
        : "pointer-events-none absolute bottom-1 left-3"}>
        <p role="status" className="text-left text-xs leading-4 text-text-secondary">
          {status === "copied" && "Copied"}
          {status === "failed" && "Copy unavailable. Select the command below and copy it manually."}
        </p>
        {status === "failed" && (
          <textarea
            aria-label="Command to copy manually"
            className="w-full resize-none rounded font-mono text-xs leading-4 text-text"
            readOnly
            rows={2}
            value={text}
            onFocus={(event) => event.currentTarget.select()}
          />
        )}
      </div>
    </div>
  );
}
