import React from "react";
import { useAuthStore } from "../stores/auth-store.js";
import { ConnectWallet } from "../components/ConnectWallet.js";
import "./LoginPage.css";

const KEY_MINTING_PAUSED = true;
const agentLabel = "connect agent";
const mcpAddress = "https://capability.network/mcp";
const arrow = <span className="login-arr" aria-hidden="true" />;
const header = (
  <header className="login-top">
    <a className="login-brand" href="/">PCC<i>.</i></a>
  </header>
);
const copyRows = [
  {
    step: "Hand this line to your agent",
    label: null,
    line: "Read https://capability.network/llms.txt and follow its self-onboarding steps.",
    phrase: "the line for your agent",
  },
  {
    step: "Or set up its tools yourself",
    label: "Claude Code",
    line: "claude mcp add --transport http pcc " + mcpAddress,
    phrase: "the Claude Code command",
  },
  { step: null, label: "Any MCP client", line: mcpAddress, phrase: "the MCP address" },
];

export function LoginPage() {
  const login = useAuthStore((s) => s.login);
  const authNotice = useAuthStore((s) => s.authNotice);
  const [key, setKey] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!key.trim() || loading) return;

    setError(null);
    setLoading(true);

    const success = await login(key.trim());

    if (!success) {
      setError("Invalid API key. Check your key and try again.");
    }
    setLoading(false);
  }

  const [copied, setCopied] = React.useState<number | null>(null);
  const agentRef = React.useRef<HTMLDetailsElement>(null);
  const quietRef = React.useRef<HTMLDetailsElement>(null);
  const keyRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    if (window.location.hash === "#agent" && agentRef.current) {
      agentRef.current.open = true;
    }
  }, []);

  React.useEffect(() => {
    if (authNotice && quietRef.current) quietRef.current.open = true;
  }, [authNotice]);

  async function copyLine(index: number) {
    try {
      await navigator.clipboard.writeText(copyRows[index].line);
      setCopied(index);
    } catch {
      return;
    }
  }

  function focusKey(event: React.SyntheticEvent<HTMLDetailsElement>) {
    if (event.currentTarget.open) keyRef.current?.focus();
  }

  const isSignup = window.location.pathname.replace(/\/+$/, "") === "/signup";

  return (
    <div className="login-page">
      {header}
      <main className="login-main">
        {isSignup ? (
          <>
            <div className="login-side login-mirror">
              <img className="login-mirror-img" src="/login/mirror.svg" width="512" height="452"
                alt="A person looks into a mirror. The mirror shows a cave man." />
            </div>
            <div className="login-col">
              <div className="login-box">
                <p className="login-label">Error</p>
                <h1 className="login-lost-code">4<i>0</i>4</h1>
                <p className="login-lost-title">Page not found.</p>
                <a className="login-btn login-btn-do login-lost-back" href="/login#agent">{agentLabel}{arrow}</a>
              </div>
            </div>
          </>
        ) : (
          <>
            <div className="login-side">
              <div className="login-shot" aria-hidden="true">
                <img className="login-shot-bg" src="/landing/robot.jpg" alt="" />
                <div className="login-shot-tint" />
                <div className="login-shot-veil" />
              </div>
              <h1 className="login-title">Physical <span className="login-y">Capability</span> Cloud</h1>
            </div>
            <div className="login-col">
              <div className="login-box">
                <p className="login-label">Console</p>
                <div className="login-doors">
                  <details className="login-door" id="agent" ref={agentRef}>
                    <summary className="login-door-btn login-door-do">
                      <span className="login-door-text">
                        <span className="login-door-name">{agentLabel}</span>
                        <span className="login-door-note">(I didnt send my agent the link in the first place, oops)</span>
                      </span>
                      {arrow}
                    </summary>
                    <div className="login-agent">
                      {KEY_MINTING_PAUSED && (
                        <p className="login-paused"><span className="login-tag">Paused</span><span>Creating API keys is paused. Your agent gets the same answer when it asks.</span></p>
                      )}
                      {copyRows.map((row, index) => (
                        <React.Fragment key={index}>
                          {row.step && <p className="login-step">{row.step}</p>}
                          <div className="login-copy">
                            {row.label && <span className="login-copy-for">{row.label}</span>}
                            <code className="login-code">{row.line}</code>
                            <button className="login-copy-btn" type="button" aria-live="polite" aria-label={(copied === index ? "Copied " : "Copy ") + row.phrase} onClick={() => copyLine(index)}>
                              {copied === index ? "Copied" : "Copy"}
                            </button>
                          </div>
                        </React.Fragment>
                      ))}
                      <p className="login-help">Your agent asks for its own key: POST /api/auth/provision. No key is shown on this page.</p>
                    </div>
                  </details>
                  <a className="login-door-btn login-door-alt" href="/signup">
                    <span className="login-door-text"><span className="login-door-name">withheld</span></span>
                    {arrow}
                  </a>
                </div>
                <details className="login-quiet" ref={quietRef} onToggle={focusKey}>
                  <summary className="login-quiet-line">Have a key or wallet? Sign in</summary>
                  <div className="login-signin">
                    <p className="login-lead">Sign in with your wallet or an API key to continue.</p>
                    <form className="login-form" onSubmit={handleSubmit}>
                      <div className="login-field">
                        <label className="login-field-label" htmlFor="api-key">API Key</label>
                        <input
                          className="login-input"
                          id="api-key"
                          type="password"
                          value={key}
                          onChange={(e) => {
                            setKey(e.target.value);
                            if (error) setError(null);
                          }}
                          placeholder="pcc_..."
                          ref={keyRef}
                          disabled={loading}
                        />
                      </div>
                      {error && <p className="login-error" role="alert">{error}</p>}
                      <button className="login-btn login-btn-do" type="submit" disabled={!key.trim() || loading}>
                        {loading ? (
                          <>
                            <span className="login-spin" aria-hidden="true" />
                            Validating...
                          </>
                        ) : (
                          <>
                            Connect
                            {arrow}
                          </>
                        )}
                      </button>
                      <p className="login-help">API keys are provisioned via the gateway API.</p>
                    </form>
                    <div className="login-wallet">
                      {authNotice && <p className="login-notice" role="status">{authNotice}</p>}
                      <ConnectWallet showNotice={false} />
                    </div>
                  </div>
                </details>
              </div>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
