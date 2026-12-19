import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { App } from "./app/App";
import { AppErrorBoundary } from "./app/AppErrorBoundary";
import { SessionProvider } from "./app/SessionProvider";
import { getRuntimeConfig } from "./config/runtime";
import "./styles.css";

const DemoApp = lazy(() =>
  import("./demo/DemoApp").then((module) => ({ default: module.DemoApp })),
);

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("The application root is missing.");

try {
  const config = getRuntimeConfig();
  document.title = config.applicationName;
  const application = config.demoMode ? (
    <Suspense
      fallback={
        <main className="auth-stage" role="status">
          Loading Project Trishula…
        </main>
      }
    >
      <DemoApp config={config} />
    </Suspense>
  ) : (
    <SessionProvider config={config}>
      <App config={config} />
    </SessionProvider>
  );
  createRoot(rootElement).render(
    <StrictMode>
      <AppErrorBoundary>
        <BrowserRouter>{application}</BrowserRouter>
      </AppErrorBoundary>
    </StrictMode>,
  );
} catch (error) {
  const message =
    error instanceof Error ? error.message : "The application could not start.";
  const main = document.createElement("main");
  const section = document.createElement("section");
  const title = document.createElement("h1");
  const paragraph = document.createElement("p");
  main.className = "fatal";
  title.textContent = "Trishula could not start";
  paragraph.textContent = message;
  section.append(title, paragraph);
  main.append(section);
  rootElement.replaceChildren(main);
}
