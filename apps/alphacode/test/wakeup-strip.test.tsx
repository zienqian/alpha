import { expect, test } from "bun:test";
import { testRender } from "./render";
import { WakeupStrip } from "../src/ui/components/wakeup-strip";

test("WakeupStrip renders active monitor watches with remaining deadline alongside regular tasks and daemons", async () => {
  const now = Date.now();
  const ui = await testRender(
    <WakeupStrip
      awaitingWakeup
      backgroundTasks={[
        {
          taskId: "bg_1",
          kind: "monitor",
          command: "tail -f app.log",
          label: "watch app errors",
          cwd: "/work",
          status: "running",
          isDaemon: false,
          startedAt: now - 10_000,
          expiresAt: now + 125_000,
          eventCount: 2,
          maxEvents: 30,
        },
        {
          taskId: "bg_2",
          command: "bun run dev",
          cwd: "/work",
          status: "running",
          isDaemon: true,
          startedAt: now - 30_000,
        },
      ]}
    />,
    { width: 100, height: 3 },
  );
  try {
    await ui.renderOnce();
    const frame = ui.captureCharFrame();
    expect(frame).toContain("1 monitor (02:0");
    expect(frame).toContain("1 daemon");
    expect(frame).toContain("auto-resumes");
  } finally {
    await ui.dispose();
  }
});
