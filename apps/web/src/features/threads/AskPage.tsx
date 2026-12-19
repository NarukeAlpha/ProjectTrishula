import { Composer } from "../composer/Composer";
import { RobinhoodMcpPanel } from "../trading/RobinhoodMcpPanel";
import { Welcome } from "./Welcome";

export function AskPage() {
  return (
    <>
      <main className="workspace-body workspace-body--with-composer">
        <Welcome />
        <div className="ask-broker-panel">
          <RobinhoodMcpPanel />
        </div>
      </main>
      <Composer activeRun={null} />
    </>
  );
}
