import { parentPort } from "node:worker_threads";
import { writeJournalRows, type JournalRow } from "./control-layer-journal";

const batch: JournalRow[] = [];
parentPort!.on("message", (row: JournalRow) => {
  batch.push(row);
  if (batch.length > 1) return;
  setTimeout(() => {
    writeJournalRows(batch);
    parentPort!.postMessage(batch.length);
    batch.length = 0;
  }, 2);
});
