import { LoginRequiredError, useAuth } from "@workos-inc/authkit-react";
import { ConvexProviderWithAuth, ConvexReactClient } from "convex/react";
import {
  createContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  use,
  type ReactNode,
} from "react";
import type { ProductionRuntimeConfig } from "../config/runtime";

type WorkOSSession = Pick<
  ReturnType<typeof useAuth>,
  "user" | "isLoading" | "signIn" | "signOut" | "getAccessToken"
>;

interface Session extends WorkOSSession {
  sessionExpired: boolean;
  expireSession: () => void;
  attempt: number;
  retry: () => void;
}

const SessionContext = createContext<Session | null>(null);

export function useSession() {
  const session = use(SessionContext);
  if (!session) throw new Error("ConvexSessionProvider is missing.");
  return session;
}

function useWorkOSAuth() {
  const {
    user,
    isLoading,
    getAccessToken,
    sessionExpired,
    expireSession,
    attempt,
  } = useSession();
  const signedIn = !!user && !isLoading && !sessionExpired;
  const current = useRef<{
    getAccessToken: typeof getAccessToken;
    attempt: number;
  } | null>(null);
  useLayoutEffect(() => {
    current.current = signedIn ? { getAccessToken, attempt } : null;
    return () => {
      current.current = null;
    };
  }, [signedIn, getAccessToken, attempt]);

  // Convex clears auth when this callback changes. Only an explicit Retry
  // should restart verification for the same WorkOS user.
  const fetchAccessToken = useCallback(
    async ({ forceRefreshToken }: { forceRefreshToken: boolean }) => {
      for (let tries = 0; current.current?.attempt === attempt; tries++) {
        try {
          const token = await current.current.getAccessToken({
            forceRefresh: forceRefreshToken,
          });
          return current.current?.attempt === attempt ? token : null;
        } catch (error) {
          if (current.current?.attempt !== attempt) return null;
          if (error instanceof LoginRequiredError) {
            current.current = null;
            expireSession();
            return null;
          }
          // Convex retries a missing initial token itself. A failed forced
          // refresh clears auth immediately, so give a brief outage one retry.
          if (!forceRefreshToken || tries > 0) return null;
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
      return null;
    },
    [attempt, expireSession],
  );

  return {
    isLoading: isLoading && !sessionExpired,
    isAuthenticated: signedIn,
    fetchAccessToken,
  };
}

interface SessionProps {
  config: ProductionRuntimeConfig;
  children: ReactNode;
  auth: WorkOSSession;
  sessionExpired: boolean;
  expireSession: () => void;
}

export function WorkOSConvexProvider(props: Omit<SessionProps, "auth">) {
  const auth = useAuth();
  return <ConvexSessionProvider {...props} auth={auth} />;
}

export function ConvexSessionProvider(props: SessionProps) {
  const { user, isLoading } = props.auth;
  const [owner, setOwner] = useState(user?.id);
  const activeOwner =
    user?.id ?? (props.sessionExpired || isLoading ? owner : undefined);
  if (activeOwner !== owner) setOwner(activeOwner);

  // Never reuse a verified identity, query cache or drafts across accounts.
  return <SessionClient key={activeOwner ?? "signed-out"} {...props} />;
}

function SessionClient({
  config,
  auth,
  children,
  sessionExpired,
  expireSession,
}: SessionProps) {
  const [attempt, setAttempt] = useState(0);
  const [client] = useState(
    () =>
      new ConvexReactClient(config.convexUrl, {
        skipConvexDeploymentUrlCheck: true,
        unsavedChangesWarning: false,
      }),
  );
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // StrictMode replays setup and cleanup on the same client.
      queueMicrotask(() => {
        if (!mounted.current) void client.close();
      });
    };
  }, [client]);

  const { user, isLoading, signIn, signOut, getAccessToken } = auth;
  const session = useMemo(
    () => ({
      user,
      isLoading,
      signIn,
      signOut,
      getAccessToken,
      sessionExpired,
      expireSession,
      attempt,
      retry: () => setAttempt((n) => n + 1),
    }),
    [
      user,
      isLoading,
      signIn,
      signOut,
      getAccessToken,
      sessionExpired,
      expireSession,
      attempt,
    ],
  );

  return (
    <SessionContext.Provider value={session}>
      <ConvexProviderWithAuth client={client} useAuth={useWorkOSAuth}>
        {children}
      </ConvexProviderWithAuth>
    </SessionContext.Provider>
  );
}
