import { useState } from "react";
import "./phone-demo.css";

const tabs = ["Chat", "Changes", "Terminal"] as const;
const original = "Hello, world!";
const edited = "Hello, Alpha!";

export function PhoneDemo({ onExit }: { onExit: () => void }) {
  const [revision, setRevision] = useState(0);
  return (
    <main className="phone-demo">
      <header>
        <strong>Alpha · Demo</strong>
        <button onClick={() => setRevision(n => n + 1)}>Reset</button>
        <button onClick={onExit}>Exit demo</button>
      </header>
      <SampleProject key={revision} />
    </main>
  );
}

// Keep the exercise entirely in memory. No host, provider, or shell is involved.
function SampleProject() {
  const [tab, setTab] = useState<typeof tabs[number]>("Chat");
  const [changed, setChanged] = useState(false);
  const [draft, setDraft] = useState("Update the greeting");
  const [attached, setAttached] = useState(false);
  const [preview, setPreview] = useState("");
  const [request, setRequest] = useState("");
  const [answer, setAnswer] = useState("");
  const [output, setOutput] = useState("");
  const current = changed ? edited : original;
  const next = changed ? original : edited;
  const pending = Boolean(request) && !answer;
  const commands = [
    ["cat greeting.txt", current],
    ["git status --short", changed ? " M greeting.txt" : "Working tree clean"],
    ["pwd", "/demo/Alpha"],
  ] as const;

  return (
    <>
      <nav aria-label="Sample project">
        {tabs.map(name => (
          <button key={name} aria-pressed={tab === name} onClick={() => setTab(name)}>{name}</button>
        ))}
      </nav>
      <section>
        <small>Sample data only. Nothing runs on your Mac.</small>
        {tab === "Chat" && (
          <>
            <h2>Update a greeting</h2>
            <p>Send a message to try a simulated edit to greeting.txt.</p>
            {request && <div className="demo-message">{request}
              {preview && <GreetingPreview text={preview} />}
            </div>}
            <div aria-live="polite">
              {pending ? (
                <div className="demo-request">
                  <strong>Allow this edit?</strong>
                  <pre>− {current}{"\n"}+ {next}</pre>
                  <button className="gm-primary-btn" onClick={() => {
                    setChanged(!changed);
                    setDraft(changed ? "Update the greeting" : "Restore the greeting");
                    setAnswer("Updated greeting.txt. Open Changes to review the file.");
                  }}>Allow once</button>
                  <button onClick={() => setAnswer("Edit denied. The file is unchanged.")}>Deny</button>
                </div>
              ) : answer}
            </div>
          </>
        )}
        {tab === "Changes" && (
          <>
            <h2>greeting.txt</h2>
            {changed ? <pre>− {original}{"\n"}+ {edited}</pre> : <p>No changes</p>}
          </>
        )}
        {tab === "Terminal" && (
          <>
            <h2>Simulated terminal</h2>
            <p>Choose a sample command.</p>
            {commands.map(([cmd, result]) => (
              <button className="demo-command" key={cmd} onClick={() => setOutput("$ " + cmd + "\n" + result)}>{cmd}</button>
            ))}
            <pre aria-live="polite">{output || "$"}</pre>
          </>
        )}
      </section>
      {tab === "Chat" && !pending && (
        <form onSubmit={event => {
          event.preventDefault();
          const text = draft.trim();
          if (!text) return;
          setRequest(text);
          setPreview(attached ? current : "");
          setAttached(false);
          setDraft(changed ? "Restore the greeting" : "Update the greeting");
          setAnswer("");
        }}>
          <div className="demo-attachment">
            <button type="button" onClick={() => setAttached(!attached)}>
              {attached ? "Remove image" : "Attach sample image"}
            </button>
            {attached && <GreetingPreview text={current} />}
          </div>
          <input name="message" aria-label="Sample message" maxLength={180}
            value={draft} onChange={event => setDraft(event.target.value)} />
          <button disabled={!draft.trim()} className="gm-primary-btn">Send</button>
        </form>
      )}
    </>
  );
}

function GreetingPreview({ text }: { text: string }) {
  return (
    <svg role="img" aria-label={`Greeting preview: ${text}`} viewBox="0 0 136 42" width="136">
      <rect width="136" height="42" rx="6" fill="var(--gm-accent-ink)" />
      <text x="68" y="26" textAnchor="middle" fontSize="14" fill="var(--gm-bg)">{text}</text>
    </svg>
  );
}
