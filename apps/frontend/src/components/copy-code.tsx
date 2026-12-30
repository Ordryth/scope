import { useRef, useState } from 'react';
import { Copy } from 'lucide-react';

export function CopyCode({ code, label }: { code: string; label: string }) {
  const block = useRef<HTMLPreElement>(null);
  const [feedback, setFeedback] = useState({ code: '', message: '' });
  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setFeedback({ code, message: 'Copied' });
    } catch {
      const selection = window.getSelection();
      if (selection && block.current) {
        const range = document.createRange();
        range.selectNodeContents(block.current);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      setFeedback({ code, message: 'Copy the selected text with Ctrl+C or ⌘C.' });
    }
  }
  return (
    <div className="code-example">
      <button type="button" onClick={copy}><Copy size={14} aria-hidden="true" /> {label}</button>
      <small role="status">{feedback.code === code && feedback.message}</small>
      <pre ref={block}><code>{code}</code></pre>
    </div>
  );
}
