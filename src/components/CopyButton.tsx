import React, { useState } from 'react';
import { Check, Copy } from 'lucide-react';

export function CopyButton({
  value,
  label,
  className = '',
}: {
  value: string | null | undefined;
  label?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);

  if (!value || value === '-') return null;

  async function handleCopy(e: React.MouseEvent) {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(value!);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      // Clipboard API may be unavailable in restricted contexts
    }
  }

  return (
    <button
      type="button"
      onClick={(e) => void handleCopy(e)}
      title={copied ? 'Tersalin!' : `Salin ${label || value}`}
      aria-label={copied ? `${label || value} tersalin` : `Salin ${label || value}`}
      className={`inline-flex items-center justify-center p-1 rounded text-slate-400 hover:text-slate-100 hover:bg-[#1e2c45] transition-colors cursor-pointer shrink-0 ${className}`}
    >
      {copied ? (
        <Check className="w-3.5 h-3.5 text-emerald-400" />
      ) : (
        <Copy className="w-3.5 h-3.5" />
      )}
    </button>
  );
}
