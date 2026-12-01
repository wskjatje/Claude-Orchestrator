import { useMemo, useState } from "react";
import { ChatMarkdown } from "@/components/chat-markdown";
import {
  stripDsmlToolMarkup,
  stripForceContinueMarkers,
} from "@/lib/compress-agent-display";

/** Cursor 式标题：`Thought` / `Thought 2s`，其余自定义标题原样保留 */
function normalizeThoughtTitle(title: string): { head: string; hint: string } {
  const t = title.trim();
  if (!t || /^(thought|thinking)\b/i.test(t) || /^思考/.test(t)) {
    const dur = t.match(/(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|秒|m|min|分)/i);
    if (dur) {
      const unit = /^ms$/i.test(dur[2]) ? "ms" : /^(m|min|分)$/i.test(dur[2]) ? "m" : "s";
      return { head: `Thought ${dur[1]}${unit}`, hint: "" };
    }
    return { head: "Thought", hint: "" };
  }
  return { head: t, hint: "" };
}

function sanitizeThoughtBody(body: string): string {
  let t = stripForceContinueMarkers(stripDsmlToolMarkup(body).text);
  t = t.replace(/^要不要我[^\n]*\??\s*$/gm, "");
  t = t.replace(/^\(执行:[^)]+\)\s*$/gm, "");
  t = t.replace(/\s*\(执行:\s*Claude CLI[^)]*\)\s*/gi, " ");
  t = t.replace(/\s*·\s*acceptEdits\b/gi, "");
  return t.replace(/\n{3,}/g, "\n\n").trim();
}

/** 思考块：默认折叠成一行 `Thought Ns`（对齐 Cursor），点击展开正文 */
export function ChatThoughtBlock({ title, body }: { title: string; body: string }) {
  const [open, setOpen] = useState(false);
  const { head, hint } = useMemo(() => normalizeThoughtTitle(title), [title]);
  const cleanBody = useMemo(() => sanitizeThoughtBody(body), [body]);
  const hasBody = Boolean(cleanBody);

  return (
    <div className="chat-thought-block">
      <button
        type="button"
        className="chat-thought-toggle"
        onClick={() => hasBody && setOpen((v) => !v)}
        aria-expanded={hasBody ? open : undefined}
        disabled={!hasBody}
      >
        <span className="chat-thought-label">{head}</span>
        {hint ? <span className="chat-thought-hint">{hint}</span> : null}
      </button>
      {open && hasBody ? (
        <div className="chat-thought-body">
          <ChatMarkdown content={cleanBody} className="chat-thought-md" />
        </div>
      ) : null}
    </div>
  );
}
