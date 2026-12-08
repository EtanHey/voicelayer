import { expect, it, spyOn } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as generation from "../tts/generation-process";
import { NativeReadPlayer } from "../tts/native-read-player";
import { deferredFixture as deferred, fixtureBarrier, fixtureCheckpoint } from "./long-read-fixture-barriers";
import { TEST_TMP } from "./setup/test-tmp";

it("a cancelled scaled clip leaves the shared tempo WAV for its replacement", async () => {
  const generationReady = deferred<void>();
  const generate = spyOn(generation, "runSpeechGeneration").mockImplementation(async argv => {
    await generationReady.promise;
    writeFileSync(argv[argv.indexOf("tempo") - 1], "synthetic WAV");
    return 0;
  });
  const requests = fixtureBarrier<{ id: number; path: string; scheduled(): void; audible(): void }>();
  const encoder = new TextEncoder();
  const spawn = spyOn(Bun, "spawn").mockImplementation((() => {
    let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({ start(controller) { stdoutController = controller; } });
    const exited = deferred<number>();
    return {
      pid: 8000, stdout, exited: exited.promise,
      stdin: {
        write(line: string) {
          const request = JSON.parse(line) as { id: number; path: string };
          requests.push({
            ...request,
            scheduled: () => stdoutController.enqueue(encoder.encode(`scheduled ${request.id} 980\n`)),
            audible: () => stdoutController.enqueue(encoder.encode(`audible ${request.id} 1234 1000 800 20 780\n`)),
          });
        },
        flush() {},
      },
      kill() { stdoutController.close(); exited.resolve(143); },
    };
  }) as typeof Bun.spawn);
  const player = new NativeReadPlayer("unused", true, "unused-sox", []);
  const source = join(TEST_TMP, "native-read-tempo-source.wav");
  try {
    const cancelled = player.start(source, 1.5);
    cancelled.kill("SIGTERM");
    expect(await cancelled.started).toBe(false);
    const replacement = player.start(source, 1.5);
    generationReady.resolve();
    const request = await requests.at(0);
    await fixtureCheckpoint();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(existsSync(request.path)).toBe(true);
    let started = false;
    void replacement.started.then(value => { started = value; });
    request.scheduled();
    await fixtureCheckpoint();
    expect(started).toBe(false);
    expect(existsSync(request.path)).toBe(true);
    request.audible();
    expect(await replacement.started).toBe(true);
    expect(await replacement.audible).toEqual({ epochMs: 1234, uptimeMs: 1000, durationMs: 800, speech: { startMs: 20, endMs: 780 } });
    await fixtureCheckpoint();
    expect(existsSync(request.path)).toBe(false);
  } finally {
    generationReady.resolve();
    await player.close();
    spawn.mockRestore();
    generate.mockRestore();
  }
});
