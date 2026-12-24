"use client";

import { useEffect } from "react";

export const KEYBOARD_SHORTCUTS: { keys: string[]; description: string }[] = [
  { keys: ["j", "↓"], description: "Next email" },
  { keys: ["k", "↑"], description: "Previous email" },
  { keys: ["e"], description: "Archive" },
  { keys: ["u"], description: "Unsubscribe and archive" },
  { keys: ["t"], description: "Create task" },
  { keys: ["r"], description: "Open in Gmail to reply" },
  { keys: ["/"], description: "Search inbox" },
  { keys: ["?"], description: "Show keyboard shortcuts" },
  { keys: ["Esc"], description: "Close this window or clear search" },
];

interface KeyboardShortcutsModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export default function KeyboardShortcutsModal({ isOpen, onClose }: KeyboardShortcutsModalProps) {
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" || e.key === "?") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="keyboard-shortcuts-title"
        className="bg-white rounded-lg shadow-xl max-w-md w-full p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-4">
          <h2 id="keyboard-shortcuts-title" className="text-xl font-semibold">
            Keyboard shortcuts
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close keyboard shortcuts"
            className="text-slate-400 hover:text-slate-600 cursor-pointer text-2xl leading-none"
          >
            ×
          </button>
        </div>
        <ul className="divide-y divide-slate-100">
          {KEYBOARD_SHORTCUTS.map((shortcut) => (
            <li key={shortcut.description} className="flex items-center justify-between py-2">
              <span className="text-sm text-slate-700">{shortcut.description}</span>
              <span className="flex gap-1">
                {shortcut.keys.map((key) => (
                  <kbd
                    key={key}
                    className="min-w-[1.75rem] px-2 py-0.5 text-xs font-mono text-center text-slate-700 bg-slate-100 border border-slate-300 rounded shadow-sm"
                  >
                    {key}
                  </kbd>
                ))}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
