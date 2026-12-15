import { requireForegroundDesktop } from "../backgroundTest.js";
import { app, dialog, ipcMain } from "electron";
import { writeFile } from "node:fs/promises";
import { transportCapture, startCaptureLoopProbe } from "./collaborationCaptureRecorder.js";
import { captureExportSchema, captureStartSchema } from "../../shared/collaborationCapture.js";
import { collaborationCaptureChannels } from "../../shared/collaborationCaptureIpc.js";
import {
  summarizeCapture,
  summarizePresenceQueue,
  captureCoverage
} from "../../shared/collaborationCaptureSummary.js";

export function registerCollaborationCaptureHandlers(): void {
  ipcMain.handle(collaborationCaptureChannels.start, (_event, input: unknown) => {
    const { captureId, scopeKey } = captureStartSchema.parse(input);
    transportCapture.start(captureId, scopeKey);
    startCaptureLoopProbe();
  });
  ipcMain.handle(collaborationCaptureChannels.stop, () => {
    transportCapture.stop();
    return transportCapture.snapshot();
  });
  ipcMain.handle(collaborationCaptureChannels.export, async (_event, input: unknown) => {
    const capture = captureExportSchema.parse(input);
    if (capture.renderer.stopReason === "running" || capture.transport.stopReason === "running") {
      throw new Error("capture_not_finished");
    }
    requireForegroundDesktop();
    const choice = await dialog.showSaveDialog({
      defaultPath: `planweave-capture-${capture.renderer.captureId}-${process.platform}.json`,
      filters: [{ name: "JSON", extensions: ["json"] }]
    });
    if (choice.canceled || !choice.filePath) return false;
    await writeFile(
      choice.filePath,
      JSON.stringify(
        {
          schemaVersion: "planweave.collaboration.capture/v3",
          environment: {
            platform: process.platform,
            arch: process.arch,
            appVersion: app.getVersion(),
            electron: process.versions.electron,
            chrome: process.versions.chrome
          },
          interpretation: {
            queue:
              "bridge_ack accepts the latest state into this connection. presence_coalesced counts local replacements without assigning a wire sequence. presence_queue_wait measures the latest state enqueue to actual socket_send on the local clock. socket_send is a local send call, not peer receipt. presence_buffer samples WebSocket queued bytes during send-budget checks. All queue samples share the capture duration and sample limits.",
            transport:
              "transport_probe measures same-socket application round trip, including both scheduling and network time. server_write/socket_write are local write callbacks, not peer acknowledgements. bufferedBytes is the WebSocket queued byte count, not the full kernel TCP queue. Server write/loop event timestamps are in diagnostics.records on the Server clock; flattened stage timestamps mark collection only. droppedRecords and pendingWrites expose incomplete server batches. Missing probes/writes are unavailable, never zero. Probes stop with capture; the last in-flight replies and writes may not be in the export. report.connection identifies Server-observed TCP ports for matching network samples (proxies or NAT can change the client port). Network-side TCP evidence must be collected in the same time window.",
            server:
              "serverForwardedMs minus serverReceivedMs measures message callback entry to pre-send, including validation and fanout. It excludes delay before the callback and actual socket transmission. Missing trace means no negotiated sender diagnostics for that message.",
            mainLoop:
              "main_event_loop_delay is lateness of a 100ms main-process timer, not CPU utilization. Captures stop automatically; the probe does not run outside capture.",
            clock:
              "Each trace uses its own monotonic clock. Match streamId and sequence across devices, but do not subtract their timestamps. Server times may only be compared within the same serverClockId.",
            cadence:
              "Intervals include pauses in input. Group receive events by peer; gaps alone are not network latency or packet loss.",
            commit:
              "Receive-to-React-commit duration is not screen presentation latency. Frames are requestAnimationFrame intervals, not GPU frames.",
            scope:
              "Transport scopeTag hashes Server origin, project and canvas. Peer numbers are local to each trace.",
            privacy:
              "No cursor coordinates, task text, names, URLs, or credentials are recorded. Export is local only."
          },
          summary: {
            renderer: summarizeCapture(capture.renderer),
            transport: summarizeCapture(capture.transport),
            presenceQueue: summarizePresenceQueue(capture.transport)
          },
          coverage: captureCoverage(capture.transport),
          ...capture
        },
        null,
        2
      ),
      "utf8"
    );
    return true;
  });
}
