import React, { useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";

function CodeBlock({ children }: { children?: React.ReactNode }) {
  const ref = useRef<HTMLPreElement>(null);
  const [copyState, setCopyState] = useState("复制代码");
  return (
    <div className="ave-chat-code">
      <button
        type="button"
        className="ghost sm"
        onClick={() => {
          void navigator.clipboard
            .writeText(ref.current?.textContent ?? "")
            .then(
              () => setCopyState("已复制"),
              () => setCopyState("复制失败"),
            );
        }}
      >
        {copyState}
      </button>
      <pre ref={ref}>{children}</pre>
    </div>
  );
}

/** GFM is rendered as React nodes. Raw HTML and executable URL schemes stay disabled. */
export const ChatMarkdown = React.memo(function ChatMarkdown({
  text,
  onOpenLink,
}: {
  text: string;
  onOpenLink?: (href: string) => boolean;
}) {
  return (
    <div className="ave-chat-markdown">
      <Markdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        urlTransform={(url) => {
          if (
            /^(https?:|mailto:)/i.test(url) ||
            url.startsWith("ave-artifact:")
          )
            return url;
          if (!/^[a-z][a-z\d+.-]*:/i.test(url) && !url.startsWith("//"))
            return url;
          return "";
        }}
        components={{
          pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
          table: ({ children }) => (
            <div className="ave-chat-table">
              <table>{children}</table>
            </div>
          ),
          a: ({ href, children }) => (
            <a
              href={href}
              target="_blank"
              rel="noreferrer noopener"
              onClick={(event) => {
                if (!href) {
                  event.preventDefault();
                  return;
                }
                if (onOpenLink?.(href)) {
                  event.preventDefault();
                  return;
                }
                if (/^https?:/i.test(href) && window.aveDesktop?.openExternal) {
                  event.preventDefault();
                  void window.aveDesktop.openExternal(href);
                } else if (!/^https?:|^mailto:/i.test(href))
                  event.preventDefault();
              }}
            >
              {children}
            </a>
          ),
          img: ({ src, alt }) => (
            <a
              href={typeof src === "string" ? src : undefined}
              onClick={(event) => {
                event.preventDefault();
                if (typeof src === "string") onOpenLink?.(src);
              }}
            >
              {alt || "图片附件"}
            </a>
          ),
        }}
      >
        {text}
      </Markdown>
    </div>
  );
});
