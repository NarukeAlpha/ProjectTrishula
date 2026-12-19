import { AuthKitProvider } from "@workos-inc/authkit-react";
import { useCallback, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import type { ProductionRuntimeConfig } from "../config/runtime";
import { WorkOSConvexProvider } from "../convex/client";
import { sanitizeReturnTo, shouldUseAuthKitDevMode } from "./authRouting";

export function SessionProvider({
  config,
  children,
}: {
  config: ProductionRuntimeConfig;
  children: ReactNode;
}) {
  const navigate = useNavigate();
  const [sessionExpired, setSessionExpired] = useState(false);
  const expireSession = useCallback(() => setSessionExpired(true), []);

  return (
    <AuthKitProvider
      clientId={config.workosClientId}
      redirectUri={config.workosRedirectUri}
      apiHostname={config.workosApiHostname}
      devMode={shouldUseAuthKitDevMode(
        window.location.hostname,
        config.workosApiHostname,
      )}
      onRefreshFailure={expireSession}
      onRefresh={() => setSessionExpired(false)}
      onRedirectCallback={({ state }) => {
        const destination = sanitizeReturnTo(state?.returnTo);
        // AuthKit strips code and state from the current URL after this callback.
        queueMicrotask(() => void navigate(destination, { replace: true }));
      }}
    >
      <WorkOSConvexProvider
        config={config}
        sessionExpired={sessionExpired}
        expireSession={expireSession}
      >
        {children}
      </WorkOSConvexProvider>
    </AuthKitProvider>
  );
}
