import { useId, useState, type FormEvent } from "react";
import { isRobinhoodCallback } from "./robinhoodAuthorization";

export interface RobinhoodHandoffProps {
  authorizationUrl: string | null;
  onDismiss(): void;
  onCompleteCallback?: (callbackUrl: string) => Promise<void>;
  completing?: boolean;
  completionError?: string | null;
}

type CopyStatus = "idle" | "copied" | "failed";

export function RobinhoodHandoff({
  authorizationUrl,
  onDismiss,
  onCompleteCallback,
  completing = false,
  completionError = null,
}: RobinhoodHandoffProps) {
  const inputId = useId();
  const [copyStatus, setCopyStatus] = useState<CopyStatus>("idle");
  const [callbackUrl, setCallbackUrl] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);

  async function copyLink() {
    if (!authorizationUrl) return;
    try {
      await navigator.clipboard.writeText(authorizationUrl);
      setCopyStatus("copied");
    } catch {
      setCopyStatus("failed");
    }
  }

  async function handleCompleteSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!onCompleteCallback || completing) return;
    const trimmed = callbackUrl.trim();
    setCallbackUrl("");
    if (!isRobinhoodCallback(trimmed, authorizationUrl)) {
      setLocalError(
        "Paste the full address from the browser tab that opened after you approved this sign-in.",
      );
      return;
    }
    setLocalError(null);
    await onCompleteCallback(trimmed);
  }

  return (
    <section className="broker-handoff" aria-label="Robinhood sign-in">
      {authorizationUrl && (
        <>
          <div>
            <h3>Step 1. Sign in to Robinhood</h3>
            <p>
              Open Robinhood in a new tab and approve the connection. If
              Robinhood asks you to use a desktop, copy the private link to your
              own computer. Keep both links private.
            </p>
          </div>
          <div className="broker-handoff-actions">
            <a
              className="primary-action broker-handoff-action"
              href={authorizationUrl}
              target="_blank"
              rel="noopener noreferrer"
              referrerPolicy="no-referrer"
            >
              Open Robinhood
            </a>
            <button
              className="secondary-action broker-handoff-action"
              type="button"
              onClick={() => void copyLink()}
            >
              Copy private link
            </button>
            <button
              className="broker-handoff-dismiss"
              type="button"
              onClick={onDismiss}
            >
              {onCompleteCallback ? "Hide link" : "Dismiss"}
            </button>
          </div>
          <p className="broker-handoff-status" aria-live="polite">
            {copyStatus === "copied"
              ? "Private link copied."
              : copyStatus === "failed"
                ? "Could not copy the link. Open it on this device instead."
                : "This one-time link expires in 20 minutes."}
          </p>
        </>
      )}
      {onCompleteCallback && (
        <form
          className="broker-callback-form"
          onSubmit={(event) => void handleCompleteSubmit(event)}
        >
          <label className="broker-callback-label" htmlFor={inputId}>
            <span>Step 2. Paste the redirect URL</span>
            <small>
              Copy the full URL from the address bar after approval, even if the
              page fails to load. Paste it here only. If you lost the link or it
              expired, select Start over.
            </small>
          </label>
          <div className="broker-callback-row">
            <input
              id={inputId}
              className="broker-callback-input"
              type="url"
              value={callbackUrl}
              onChange={(event) => {
                setCallbackUrl(event.target.value);
                if (localError) setLocalError(null);
              }}
              placeholder="http://127.0.0.1:8787/callback?…"
              maxLength={16_384}
              autoComplete="off"
              spellCheck={false}
              disabled={completing}
            />
            <button
              className="primary-action broker-handoff-action"
              type="submit"
              disabled={completing}
            >
              {completing ? "Finishing…" : "Finish connection"}
            </button>
          </div>
          {(localError ?? completionError) && (
            <p className="connection-note connection-note--error" role="alert">
              {localError ?? completionError}
            </p>
          )}
        </form>
      )}
    </section>
  );
}
