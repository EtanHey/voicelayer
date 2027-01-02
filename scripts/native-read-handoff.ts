import assert from "node:assert/strict";

export function checkHandoff(lines: readonly string[], hosted: boolean, slowLocal = false): string {
  const events = lines.filter(line => !line.startsWith("frames ")).map(line => {
    const [phase, id, uptimeOrEpoch, audibleUptime] = line.split(" ");
    const timeMs = phase === "audible" ? audibleUptime : uptimeOrEpoch;
    const at = Number(timeMs);
    assert(timeMs && Number.isFinite(at), `Missing helper uptime timestamp in ${line}`);
    return [`${phase} ${id}`, at] as const;
  });
  const times = new Map(events);
  const render = times.get("rendered 1"), scheduled = times.get("scheduled 2");
  const drain = times.get("drained 1"), audible = times.get("audible 2");
  assert(render !== undefined && scheduled !== undefined && drain !== undefined && audible !== undefined, JSON.stringify(events));
  const submissionDelay = scheduled - render;
  const drainMargin = drain - scheduled;
  const playbackGap = audible - drain;
  const callbackOrderAllowanceMs = 10;
  // One of 81 hosted submissions took 50.27 ms, with two more at 45.77 and 47.04.
  // Allow hosted jitter while staying below the fixture's 100 ms pre-drain tail.
  const submissionBudgetMs = hosted ? 80 : 50;
  const playbackGapBudgetMs = hosted ? 150 : 50;
  const summary = `Native read handoff: render-to-scheduled ${submissionDelay.toFixed(2)} ms, ` +
    `scheduled-to-drain ${drainMargin.toFixed(2)} ms, drain-to-audible ${playbackGap.toFixed(2)} ms ` +
    `(${submissionBudgetMs} ms submission budget, ${playbackGapBudgetMs} ms gap budget, ${hosted ? "GitHub-hosted runner" : slowLocal ? "slow local" : "standard"})`;
  assert(submissionDelay >= 0 && submissionDelay <= submissionBudgetMs,
    `${summary}\nReady successor missed the ${submissionBudgetMs} ms submission budget`);
  assert(drainMargin > 0, `${summary}\nReady successor waited for the preceding device drain`);
  // The tail precedes the end fence. The very next sample must be the start
  // fence, even when the two dataPlayedBack callbacks arrive out of order.
  const markers = lines.filter(line => line.startsWith("frames "));
  assert(markers.length === 1 && /^frames -?\d+ -?\d+$/.test(markers[0]),
    `${summary}\nExpected exactly one end and one start marker, got ${JSON.stringify(markers)}`);
  const [, end, start] = markers[0].split(" ").map(Number);
  assert(Number.isSafeInteger(end) && Number.isSafeInteger(start) && start === end + 1,
    `${summary}\nExpected adjacent handoff frames, got end ${end} and start ${start}`);
  const reversed = playbackGap < -callbackOrderAllowanceMs;
  assert((hosted || slowLocal || !reversed) && playbackGap <= playbackGapBudgetMs,
    `${summary}\nExpected drain-to-audible callback gap between -${callbackOrderAllowanceMs} and ${playbackGapBudgetMs} ms, ` +
    `got ${playbackGap.toFixed(3)} ms`);
  return summary + ` (frames ${end} to ${start})` +
    (reversed ? " signals came out of order, frames were right" : "");
}
