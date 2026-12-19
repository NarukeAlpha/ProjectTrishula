import {
  usePaginatedQuery,
  useQuery,
  type PaginatedQueryArgs,
  type PaginatedQueryReference,
  type UsePaginatedQueryReturnType,
} from "convex/react";
import {
  getFunctionName,
  type FunctionReference,
  type FunctionArgs,
  type FunctionReturnType,
} from "convex/server";
import { createContext, use, useState } from "react";

export const QueriesPaused = createContext(false);

// Unsubscribe when Convex loses auth. Otherwise a protected query can throw
// into the app error boundary and destroy the very draft we're preserving.
// Keep only this hook's last result for the same arguments until it resumes.
function useLastResult<T>(key: string, result: T | undefined) {
  const [last, setLast] = useState({ key, result });
  if (key !== last.key || (result !== undefined && result !== last.result)) {
    setLast({ key, result });
    return result;
  }
  return last.result;
}

export function useSessionQuery<Query extends FunctionReference<"query">>(
  query: Query,
  args: FunctionArgs<Query> | "skip",
): FunctionReturnType<Query> | undefined {
  const paused = use(QueriesPaused);
  const result = useQuery(query, paused ? "skip" : args);
  return useLastResult(JSON.stringify([getFunctionName(query), args]), result);
}

export function useSessionPaginatedQuery<Query extends PaginatedQueryReference>(
  query: Query,
  args: PaginatedQueryArgs<Query>,
  options: { initialNumItems: number },
): UsePaginatedQueryReturnType<Query> {
  const paused = use(QueriesPaused);
  const page = usePaginatedQuery(query, paused ? "skip" : args, options);
  const loading = page.status === "LoadingFirstPage";
  const results = useLastResult(
    JSON.stringify([getFunctionName(query), args]),
    loading ? undefined : page.results,
  );
  return loading && results
    ? { ...page, results, status: "LoadingMore", isLoading: true }
    : page;
}
