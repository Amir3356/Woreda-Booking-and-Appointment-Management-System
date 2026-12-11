import { useEffect, useRef, useState } from "react";
import { Loader2, Send, X } from "lucide-react";
import { chatApi } from "@/api";
import { useEscapeKey } from "@/hooks";

function ChatbotRobotIcon({ className = "" }) {
  return (
    <svg
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      {/* Antenna */}
      <line x1="32" y1="10" x2="32" y2="17" stroke="#f2c14e" strokeWidth="3" strokeLinecap="round" />
      <circle cx="32" cy="8.5" r="3.5" fill="#f2c14e" />
      {/* Side ear pods */}
      <rect x="8" y="27" width="6" height="14" rx="3" fill="#f2c14e" />
      <rect x="50" y="27" width="6" height="14" rx="3" fill="#f2c14e" />
      {/* Head shell */}
      <rect x="13" y="17" width="38" height="31" rx="14" fill="#ffffff" />
      {/* Dark visor */}
      <rect x="18" y="23" width="28" height="19" rx="8" fill="#173a2b" />
      {/* Happy arch eyes */}
      <path
        d="M23 31.5C24 29 27.5 29 28.5 31.5"
        stroke="#f2c14e"
        strokeWidth="2.6"
        strokeLinecap="round"
      />
      <path
        d="M35.5 31.5C36.5 29 40 29 41 31.5"
        stroke="#f2c14e"
        strokeWidth="2.6"
        strokeLinecap="round"
      />
      {/* Friendly smile */}
      <path
        d="M28.5 36.5C30 38.5 34 38.5 35.5 36.5"
        stroke="#ffffff"
        strokeWidth="2.3"
        strokeLinecap="round"
      />
      {/* Chat tail accent at bottom */}
      <path d="M25 50.5C27.5 53 36.5 53 39 50.5" stroke="#f2c14e" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

const WELCOME_MESSAGE = {
  id: "welcome",
  role: "model",
  text: "Hello! I'm the WoredaCare Assistant. Ask me about booking appointments, available services, tracking your request, or how the desk queue works.",
};

const QUICK_PROMPTS = [
  "How do I book an appointment?",
  "What services are available?",
  "How does the desk queue work?",
];

export default function HeroChatbot() {
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("");
  const [messages, setMessages] = useState([WELCOME_MESSAGE]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const listRef = useRef(null);
  const inputRef = useRef(null);

  useEscapeKey(open, () => setOpen(false));

  useEffect(() => {
    if (open) {
      inputRef.current?.focus();
    }
  }, [open]);

  useEffect(() => {
    if (listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [messages, sending, open]);

  const submitPrompt = async (rawText) => {
    const text = rawText.trim();
    if (!text || sending) return;

    setError("");
    const userMsg = { id: `u-${Date.now()}`, role: "user", text };
    const history = messages
      .filter((m) => m.id !== "welcome")
      .slice(-10)
      .map(({ role, text: t }) => ({ role, text: t }));

    setMessages((prev) => [...prev, userMsg]);
    setInput("");
    setSending(true);

    try {
      const res = await chatApi.sendMessage(text, history);
      const reply = res?.data?.reply || "Sorry, I couldn't generate a response.";
      setMessages((prev) => [
        ...prev,
        { id: `m-${Date.now()}`, role: "model", text: reply },
      ]);
    } catch (err) {
      setError(err?.message || "Unable to reach the assistant right now.");
    } finally {
      setSending(false);
    }
  };

  const handleSubmit = (e) => {
    e.preventDefault();
    submitPrompt(input);
  };

  return (
    <div className="lp-chatbot">
      {!open ? (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="lp-chatbot-trigger"
          aria-label="Open WoredaCare AI Assistant"
          title="WoredaCare AI Assistant"
        >
          <ChatbotRobotIcon className="lp-chatbot-svg" />
        </button>
      ) : (
        <section className="lp-chatbot-panel" aria-label="WoredaCare AI Assistant">
          <header className="lp-chatbot-head">
            <div className="lp-chatbot-head-title">
              <span className="lp-chatbot-avatar" aria-hidden="true">
                <ChatbotRobotIcon className="lp-chatbot-avatar-svg" />
              </span>
              <div>
                <h3>WoredaCare Assistant</h3>
                <p>Powered by Google Gemini</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="lp-chatbot-close"
              aria-label="Close assistant"
              title="Close"
            >
              <X />
            </button>
          </header>

          <div ref={listRef} className="lp-chatbot-messages">
            {messages.map((m) => (
              <div
                key={m.id}
                className={`lp-chatbot-msg ${
                  m.role === "user" ? "lp-chatbot-msg--user" : "lp-chatbot-msg--bot"
                }`}
              >
                {m.text}
              </div>
            ))}

            {messages.length === 1 && !sending && (
              <div className="lp-chatbot-chips">
                {QUICK_PROMPTS.map((q) => (
                  <button
                    key={q}
                    type="button"
                    onClick={() => submitPrompt(q)}
                    className="lp-chatbot-chip"
                  >
                    {q}
                  </button>
                ))}
              </div>
            )}

            {sending && (
              <div className="lp-chatbot-msg lp-chatbot-msg--bot lp-chatbot-typing">
                <Loader2 className="lp-chatbot-spin" aria-hidden="true" />
                <span>Thinking…</span>
              </div>
            )}

            {error && (
              <div role="alert" className="lp-chatbot-error">
                {error}
              </div>
            )}
          </div>

          <form onSubmit={handleSubmit} className="lp-chatbot-form">
            <input
              ref={inputRef}
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Ask about services or booking..."
              maxLength={1000}
              disabled={sending}
              aria-label="Chat message"
            />
            <button
              type="submit"
              disabled={!input.trim() || sending}
              aria-label="Send message"
              title="Send"
            >
              <Send aria-hidden="true" />
            </button>
          </form>
        </section>
      )}
    </div>
  );
}
