import type { LlmContent, LlmMessage } from "@/lib/identity";
import { contentNotes, isLongText, jsonBlock, prettyArgs, roleWord, textParts } from "@/lib/llm-content";
import { Clamped } from "./clamped";

/**
 * A call's prompt and reply as a chat transcript (P8.6): system, user, assistant and tool
 * messages in order, the tools an assistant asked for with their arguments, then the reply.
 * Redacted values, media and cuts show as marked tokens, never as the raw value. Content that
 * was not captured, or that the viewer may not read, says so in one line.
 */
export function Transcript({ content }: { content: LlmContent | undefined }) {
  if (!content || content.state === "none") {
    return <p className="tr-fnote ai-tx__none">Prompts and replies weren’t captured for this call.</p>;
  }
  if (content.state === "hidden") return <HiddenContent />;
  if (content.state === "omitted") return <p className="tr-fnote">Open the call to read its messages.</p>;
  if (content.state === "unavailable") return <p className="tr-fnote">Prompts and replies couldn’t be loaded just now.</p>;
  if (content.state === "off") return <p className="tr-fnote ai-tx__none">This project doesn’t store prompts and replies.</p>;
  const notes = contentNotes(content);
  return (
    <div className="ai-tx">
      <ol className="ai-tx__list" aria-label="Messages">
        {content.messages.map((m, i) => (
          <Message key={i} m={m} />
        ))}
        {content.reply ? <Message m={content.reply} reply /> : null}
      </ol>
      {notes.map((n) => (
        <p key={n} className="tr-fnote">
          {n}
        </p>
      ))}
    </div>
  );
}

/** Where content would be, for a viewer without `ai.content.read`. */
export function HiddenContent() {
  return (
    <p className="ai-tx__hidden">
      <b>Hidden by permission.</b> Prompts and replies are readable by project admins.
    </p>
  );
}

function Message({ m, reply = false }: { m: LlmMessage; reply?: boolean }) {
  const { word, tool } = roleWord(m, reply);
  const json = m.role === "tool" ? jsonBlock(m.text) : null;
  const parts = json === null ? textParts(m.text) : [];
  const text = parts.length ? (
    <div className="ai-tx__text">
      {parts.map((p, i) =>
        p.kind === "text" ? (
          <span key={i}>{p.text}</span>
        ) : (
          <mark key={i} className={`ai-tx__mark ai-tx__mark--${p.kind}`}>
            {p.text}
          </mark>
        ),
      )}
    </div>
  ) : null;
  return (
    <li className={`ai-tx__msg ai-tx__msg--${m.role}${reply ? " is-reply" : ""}`}>
      <div className="ai-tx__who">
        <span className="ai-tx__role">{word}</span>
        {tool ? (
          <>
            {" · "}
            <code className="ai-tx__tool">{tool}</code>
          </>
        ) : null}
        {m.truncated ? <span className="ai-tx__cut"> · cut</span> : null}
      </div>
      {json !== null ? <pre className="ai-tx__args">{json}</pre> : null}
      {text && !reply && isLongText(m.text) ? <Clamped>{text}</Clamped> : text}
      {m.tool_calls.map((t, i) => (
        <div key={t.id || i} className="ai-tx__call">
          <div className="ai-tx__callname">
            Asked for <code>{t.name}</code>
          </div>
          {prettyArgs(t.arguments) ? <pre className="ai-tx__args">{prettyArgs(t.arguments)}</pre> : null}
        </div>
      ))}
    </li>
  );
}
