// Keep capture admission independent of model startup and teardown imports.
let until = 0;
let presence: { polishAllowed(): boolean } | null = null;

export function setPreviewPresence(controller: typeof presence) {
  presence = controller;
}

export function setPreviewPressureUntil(deadline: number) {
  until = deadline;
}

export function recentMemoryPressure() {
  return Date.now() < until || (presence !== null && !presence.polishAllowed());
}
