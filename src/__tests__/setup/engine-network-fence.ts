/**
 * No isolated test run may reach the resident engines: the clone voice engine
 * and the polish server listen on fixed loopback ports that belong to the app
 * someone is using. The rules join the preload's one kernel policy
 * (stt-spawn-guard.ts), so fetch, node:net, curl, Python and every other
 * descendant are refused, whatever a test mocks, restores or forgets.
 */
export const RESIDENT_ENGINE_PORTS = [8080, 8880] as const;

/** Fenced by the same rule, served by nobody: proves enforcement without
 * ever connecting to a resident port. */
export const FENCE_CANARY_PORT = 38880;

/** Any address, not just 127.0.0.1: the all-zero address and ::1 reach loopback too. */
export const ENGINE_FENCE_RULES = [...RESIDENT_ENGINE_PORTS, FENCE_CANARY_PORT]
  .map(port => `(deny network-outbound (remote tcp "*:${port}"))`).join("");

// Everything /bin/bash prints when the kernel refuses the canary connect itself.
const CANARY_REFUSAL = "/bin/bash: connect: Operation not permitted\n" +
  `/bin/bash: /dev/tcp/127.0.0.1/${FENCE_CANARY_PORT}: Operation not permitted\n`;

/** The kernel answers EPERM through the fence; an open host answers ECONNREFUSED.
 * Any other failure proves nothing, even one that mentions the same error. */
export function engineFenceEnforced(spawnSync: typeof Bun.spawnSync, timeout: number): boolean {
  // isolation-exempt: an inherited BASH_ENV startup script could answer for the kernel
  const result = spawnSync(["/bin/bash", "-c", `exec 3<>/dev/tcp/127.0.0.1/${FENCE_CANARY_PORT}`], {
    env: { LC_ALL: "C" }, stdin: "ignore", stdout: "ignore", stderr: "pipe", timeout,
  });
  return result.exitCode === 1 && result.stderr!.toString() === CANARY_REFUSAL;
}
