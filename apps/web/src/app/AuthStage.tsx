import { useConvexAuth } from "convex/react";
import { useState } from "react";
import { useLocation } from "react-router-dom";
import { useSession } from "../convex/client";
import { changeWorkOSAccount } from "./authRecovery";
import { signInState } from "./authRouting";

const signInError = "WorkOS sign-in could not start. Try again.";
const expiredNotice = "Your session expired. Sign in again to reconnect.";

export function SessionBanner() {
  const { sessionExpired, retry, signIn } = useSession();
  const location = useLocation();
  const [failed, setFailed] = useState(false);
  return (
    <div
      className="notice warning notice-with-action session-banner"
      role="alert"
    >
      <span>
        {sessionExpired
          ? `${expiredNotice} Copy any unsaved text first.`
          : "Trishula could not reconnect. Retry to verify your access."}
        {failed && ` ${signInError}`}
      </span>
      <button
        type="button"
        onClick={() => {
          if (!sessionExpired) return retry();
          setFailed(false);
          void signIn(signInState(location)).catch(() => setFailed(true));
        }}
      >
        {sessionExpired ? "Sign in again" : "Retry"}
      </button>
    </div>
  );
}

export function AuthStage({
  signInFailed = false,
}: {
  signInFailed?: boolean;
}) {
  const { user, isLoading, signIn, signOut, sessionExpired, retry } =
    useSession();
  const location = useLocation();
  const [failed, setFailed] = useState(signInFailed);
  const convexAuth = useConvexAuth();
  const isChecking =
    !sessionExpired && (isLoading || (user !== null && convexAuth.isLoading));
  const unverified =
    !sessionExpired && !isChecking && !!user && !convexAuth.isAuthenticated;
  let status = "Sign in with your approved work account to continue.";
  if (failed) status = signInError;
  else if (sessionExpired) status = expiredNotice;
  else if (isLoading) status = "Checking your WorkOS session…";
  else if (isChecking) status = "Verifying your Trishula access…";
  else if (unverified)
    status =
      "We couldn’t verify your Trishula access. Check your connection and retry, or use an approved account.";

  function startSignIn() {
    setFailed(false);
    const openWorkOS = () => signIn(signInState(location));
    const request = unverified
      ? changeWorkOSAccount(
          { signIn: openWorkOS, signOut },
          window.location.origin,
        )
      : openWorkOS();
    void request.catch(() => setFailed(true));
  }

  return (
    <main className="auth-stage">
      <section className="auth-card" aria-labelledby="auth-title">
        <div className="auth-mark" aria-hidden="true">
          T
        </div>
        <div className="eyebrow">FOREST LEDGER</div>
        <h1 id="auth-title">Project Trishula</h1>
        <p
          role={failed || sessionExpired || unverified ? "alert" : "status"}
          data-state={failed ? "error" : "normal"}
        >
          {status}
        </p>
        {!isChecking && (
          <div className="auth-actions">
            {unverified && (
              <button
                type="button"
                className="primary-action"
                onClick={() => {
                  setFailed(false);
                  retry();
                }}
              >
                Retry
              </button>
            )}
            <button
              type="button"
              className={unverified ? "secondary-action" : "primary-action"}
              onClick={startSignIn}
            >
              {unverified ? "Use another account" : "Sign in with WorkOS"}
            </button>
          </div>
        )}
        {unverified && <small>Signed in to WorkOS as {user.email}</small>}
      </section>
    </main>
  );
}
