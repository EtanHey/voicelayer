import { useFixtureEdgePython } from "./setup/edge-python";
import { handleSocketCommand } from "../socket-handlers";
import { __resetBinarySpawnForTests } from "../resolve-binary";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import * as os from "os";
import { TEST_TMP } from "./setup/test-tmp";
import { speak, speakText, resolveLongReadProfile, awaitCurrentPlayback, stopPlayback, VoiceProfileUnavailableError } from "../tts";
import * as recording from "../recording-state";
import * as socket from "../socket-client";
import * as qwen from "../tts/qwen3";
import * as xtts from "../tts/xtts";
import * as f5 from "../tts/f5tts";
import { recordFirstAudio, readTTSControlsStatus } from "../tts-controls-status";

useFixtureEdgePython();
const dir=join(TEST_TMP,"tts-wiring");
let saved: Record<string,string|undefined>;
let spies: Array<ReturnType<typeof spyOn>>=[];
let argv: string[][]=[];
beforeEach(()=>{
 __resetBinarySpawnForTests();
 mkdirSync(dir,{recursive:true}); argv=[];
 saved=Object.fromEntries(["VOICELAYER_TTS_SETTINGS_PATH","QA_VOICE_TTS_VOICE","QA_VOICE_TTS_RATE","QA_VOICE_TTS_REQUIRE_CLONE"].map(k=>[k,process.env[k]]));
 process.env.VOICELAYER_TTS_SETTINGS_PATH=join(dir,"settings.json"); delete process.env.QA_VOICE_TTS_VOICE; delete process.env.QA_VOICE_TTS_RATE; delete process.env.QA_VOICE_TTS_REQUIRE_CLONE;
 spies.push(spyOn(recording,"getEffectiveRecordingState").mockReturnValue("idle"),spyOn(socket,"broadcast").mockImplementation(()=>{}));
 spies.push(spyOn(Bun,"spawn").mockImplementation(((cmd: string[])=>{
      if (cmd[0] === "which" && cmd[1] === "ffmpeg") return {pid: 89990, exited: Promise.resolve(0), stdout: new Blob(["ffmpeg\n"]).stream(), kill() {}};
      if (cmd[1] === "-version") return {pid: 89991, exited: Promise.resolve(cmd[0] === "ffmpeg" ? 0 : 1), kill() {}};
   argv.push([...cmd]);
   const media=cmd.find(a=>a.startsWith("--write-media="))?.split("=").slice(1).join("=");
   if(media) writeFileSync(media,"fake mp3");
   if(cmd[0]==="ffmpeg" && cmd.at(-1)?.endsWith(".mp3")) writeFileSync(cmd.at(-1)!,"converted audio");
   return {pid:98765,exited:Promise.resolve(0),stdout:new Blob([new Uint8Array([0,0])]).stream(),kill:()=>{}};
 }) as never));
 spies.push(spyOn(Bun,"spawnSync").mockImplementation(((cmd: string[])=>{
   if (cmd[0] === "which" && ["ffmpeg", "ffprobe"].includes(cmd[1])) return {exitCode: 0, stdout: Buffer.from(`${cmd[1]}\n`), stderr: Buffer.alloc(0)};
      if (cmd[1] === "-version") return {exitCode: ["ffmpeg", "ffprobe"].includes(cmd[0]) ? 0 : 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0)};
   argv.push([...cmd]); if(cmd[0]==="ffmpeg" && cmd.includes("-af")) writeFileSync(cmd.at(-1)!,"rate adjusted"); return {exitCode:0,stdout:Buffer.from("1.0"),stderr:Buffer.alloc(0)};}) as never));
});
afterEach(async()=>{stopPlayback(); await awaitCurrentPlayback(); for(const s of spies.splice(0))s.mockRestore(); for(const [k,v]of Object.entries(saved)) {if(v===undefined)delete process.env[k];else process.env[k]=v;} rmSync(dir,{recursive:true,force:true});});
function synthArgs(){return argv.filter(a=>a.some(x=>x.startsWith("--voice="))).map(a=>a.filter(x=>x.startsWith("--voice=")||x.startsWith("--rate=")));}
// Literal legacy argv oracle: mode rates and all three slowdown bands, captured independently of the resolver.
const goldenCases: Array<[number, string | undefined, string, number]> = [
 [5,undefined,"+0%",1],
 [5,"announce","+10%",1],[5,"brief","-10%",1],[5,"consult","+5%",1],[5,"converse","+0%",1],
 [350,"announce","+5%",1],[350,"brief","-15%",1],[350,"consult","+0%",1],[350,"converse","-5%",1],
 [650,"announce","+0%",2],[650,"brief","-20%",2],[650,"consult","-5%",2],[650,"converse","-10%",2],
 [1100,"announce","-5%",3],[1100,"brief","-25%",3],[1100,"consult","-10%",3],[1100,"converse","-15%",3],
];
test("R3 golden matrix covers all four modes and every slowdown band",()=>{
 expect([...new Set(goldenCases.map(([,mode])=>mode).filter(Boolean))].sort()).toEqual(["announce","brief","consult","converse"]);
 for(const minimum of [300,600,1000]) expect(goldenCases.some(([length])=>length>=minimum && length<(minimum===300?600:minimum===600?1000:Infinity))).toBe(true);
});
test("unset settings preserve byte-identical legacy voice/rate argv across modes and lengths",async()=>{
 for(const [length,mode,rate,chunks] of goldenCases) {
  argv=[];
  await speak("x".repeat(length),{mode}); await awaitCurrentPlayback();
  expect(synthArgs()).toEqual(Array.from({length:chunks},()=>["--voice=en-US-JennyNeural",`--rate=${rate}`]));
 }
 argv=[];
 await speak("hello",{rate:"+25%"});await awaitCurrentPlayback();
 expect(synthArgs()).toEqual([["--voice=en-US-JennyNeural","--rate=+25%"]]);
});
test("next speak rereads SHORT settings, explicit args win, env keeps mode precedence",async()=>{
 writeFileSync(process.env.VOICELAYER_TTS_SETTINGS_PATH!,JSON.stringify({profiles:{short:{engine:"edge",voice:"en-US-GuyNeural",rate:"+20%"},long:{voice:"en-US-AriaNeural"}}}));
 await speak("hello",{mode:"brief"}); await awaitCurrentPlayback();
 await speak("hello",{voice:"en-US-AndrewNeural",rate:"+30%"}); await awaitCurrentPlayback();
 process.env.QA_VOICE_TTS_RATE="+50%";
 await speak("hello",{mode:"brief"}); await awaitCurrentPlayback();
 expect(synthArgs()).toEqual([["--voice=en-US-GuyNeural","--rate=+20%"],["--voice=en-US-AndrewNeural","--rate=+30%"],["--voice=en-US-GuyNeural","--rate=-10%"]]);
});
test("configured clone uses cascade even for short announcements",async()=>{
 writeFileSync(process.env.VOICELAYER_TTS_SETTINGS_PATH!,JSON.stringify({profiles:{short:{engine:"clone",voice:"fixture",rate:"+0%"}}}));
 spies.push(spyOn(qwen,"loadProfile").mockReturnValue({name:"fixture",engine:"qwen3-tts"} as never),spyOn(xtts,"isXTTSAvailable").mockReturnValue(false),spyOn(f5,"isF5TTSAvailable").mockReturnValue(false));
 const synth=spyOn(qwen,"synthesizeCloned").mockResolvedValue(Buffer.from("audio"));spies.push(synth);
 const result=await speak("hello",{mode:"announce"});await awaitCurrentPlayback();
 expect(synth).toHaveBeenCalled(); expect(result.engine).toBe("qwen3-tts");
});

test("auto uses LONG, logs actual spawn latency once, and publishes it",async()=>{
 writeFileSync(process.env.VOICELAYER_TTS_SETTINGS_PATH!,JSON.stringify({short_limit_chars:10,profiles:{long:{engine:"edge",voice:"en-US-AriaNeural"}}}));
 const logs=spyOn(console,"error").mockImplementation(()=>{});spies.push(logs);
 let started: number|undefined;
 await speak("hello long reader",{profile:"auto",onPlaybackStart:t=>{started=t;}});await awaitCurrentPlayback();
 expect(synthArgs()[0]).toEqual(["--voice=en-US-AriaNeural","--rate=+0%"]);
 expect(started).toBeDefined();
 const lines=logs.mock.calls.filter(([line])=>String(line).startsWith("[tts] first_audio_ms="));
 expect(lines).toHaveLength(1);
 expect(String(lines[0][0])).toMatch(/profile=long engine=edge-tts voice=en-US-AriaNeural chars=17$/);
 const ms=Number(String(lines[0][0]).match(/first_audio_ms=(\d+)/)![1]);
 expect(readTTSControlsStatus().profiles.long.last_first_audio_ms).toBe(ms);
});
test("explicit edge engine bypasses clone lookup; clone fallback logs actual edge engine",async()=>{
 writeFileSync(process.env.VOICELAYER_TTS_SETTINGS_PATH!,JSON.stringify({profiles:{short:{engine:"edge",voice:"en-US-GuyNeural"}}}));
 const profile=spyOn(qwen,"loadProfile").mockReturnValue({name:"fixture",engine:"qwen3-tts",fallback:"en-US-AriaNeural"} as never);spies.push(profile);
 await speak("hello");await awaitCurrentPlayback(); expect(profile).not.toHaveBeenCalled();
 writeFileSync(process.env.VOICELAYER_TTS_SETTINGS_PATH!,JSON.stringify({profiles:{short:{engine:"clone",voice:"fixture"}}}));
 spies.push(spyOn(xtts,"isXTTSAvailable").mockReturnValue(false),spyOn(f5,"isF5TTSAvailable").mockReturnValue(false),spyOn(qwen,"synthesizeCloned").mockResolvedValue(null));
 const logs=spyOn(console,"error").mockImplementation(()=>{});spies.push(logs);
 await speak("hello");await awaitCurrentPlayback();
 expect(logs.mock.calls.some(([line])=>String(line).includes("profile=short engine=edge-tts voice=en-US-AriaNeural"))).toBe(true);
});
test.each(["darwin", "linux"] as const)("clone rate adjusts audio before player spawn and explicit rate wins (%s)",async(platform)=>{
 spies.push(spyOn(os,"platform").mockReturnValue(platform));
 writeFileSync(process.env.VOICELAYER_TTS_SETTINGS_PATH!,JSON.stringify({profiles:{short:{engine:"clone",voice:"fixture",rate:"+20%"}}}));
 spies.push(spyOn(qwen,"loadProfile").mockReturnValue({name:"fixture",engine:"qwen3-tts"} as never),spyOn(xtts,"isXTTSAvailable").mockReturnValue(false),spyOn(f5,"isF5TTSAvailable").mockReturnValue(false),spyOn(qwen,"synthesizeCloned").mockResolvedValue(Buffer.from("audio")));
 await speak("hello",{rate:"+30%"});await awaitCurrentPlayback();
 expect(argv.find(a=>a.includes("-af"))).toContain("atempo=1.3");
 expect(argv.some(a=>a[0]===(platform === "darwin" ? "afplay" : "mpv") && a.at(-1)?.endsWith(".rate.mp3"))).toBe(true);
});
test("explicit clone voice retains legacy announce shortcut over configured engine",async()=>{
 writeFileSync(process.env.VOICELAYER_TTS_SETTINGS_PATH!,JSON.stringify({profiles:{short:{engine:"edge",voice:"en-US-GuyNeural"}}}));
 spies.push(spyOn(qwen,"loadProfile").mockReturnValue({name:"fixture",engine:"qwen3-tts",fallback:"en-US-AriaNeural"} as never),spyOn(xtts,"isXTTSAvailable").mockReturnValue(false),spyOn(f5,"isF5TTSAvailable").mockReturnValue(false));
 const synth=spyOn(qwen,"synthesizeCloned").mockResolvedValue(Buffer.from("audio"));spies.push(synth);
 await speak("hello",{voice:"fixture",mode:"announce"});await awaitCurrentPlayback();
 expect(synth).not.toHaveBeenCalled();expect(synthArgs()[0]).toEqual(["--voice=en-US-AriaNeural","--rate=+10%"]);
});
test("env rate overrides saved clone rate",async()=>{
 writeFileSync(process.env.VOICELAYER_TTS_SETTINGS_PATH!,JSON.stringify({profiles:{short:{engine:"clone",voice:"fixture",rate:"+20%"}}}));
 process.env.QA_VOICE_TTS_RATE="+50%";
 spies.push(spyOn(qwen,"loadProfile").mockReturnValue({name:"fixture",engine:"qwen3-tts"} as never),spyOn(xtts,"isXTTSAvailable").mockReturnValue(false),spyOn(f5,"isF5TTSAvailable").mockReturnValue(false),spyOn(qwen,"synthesizeCloned").mockResolvedValue(Buffer.from("audio")));
 await speak("hello");await awaitCurrentPlayback();
 expect(argv.find(a=>a.includes("-af"))).toContain("atempo=1.5");
});

function cloneFixture(audio: Buffer | null = Buffer.from("audio")) {
 spies.push(spyOn(qwen,"hasClonedProfile").mockImplementation(v=>v==="fixture"),spyOn(qwen,"loadProfile").mockImplementation(v=>v==="fixture"?{name:"fixture",engine:"qwen3-tts",fallback:"en-US-AriaNeural"} as never:null),spyOn(xtts,"isXTTSAvailable").mockReturnValue(false),spyOn(f5,"isF5TTSAvailable").mockReturnValue(false),spyOn(qwen,"synthesizeCloned").mockResolvedValue(audio));
}
test("R1 file clone plus env edge or empty produces edge argv without throwing",async()=>{
 cloneFixture(); writeFileSync(process.env.VOICELAYER_TTS_SETTINGS_PATH!,JSON.stringify({profiles:{short:{engine:"clone",voice:"fixture"}}}));
 for(const voice of ["en-US-JennyNeural",""]) {process.env.QA_VOICE_TTS_VOICE=voice; await speak("hello");await awaitCurrentPlayback();}
 expect(synthArgs()).toEqual([["--voice=en-US-JennyNeural","--rate=+0%"],["--voice=en-US-JennyNeural","--rate=+0%"]]);
});
test("R1 env clone bypasses persisted edge engine",async()=>{
 cloneFixture();writeFileSync(process.env.VOICELAYER_TTS_SETTINGS_PATH!,JSON.stringify({profiles:{short:{engine:"edge",voice:"en-US-JennyNeural"}}}));
 process.env.QA_VOICE_TTS_VOICE="fixture";
 expect((await speak("hello",{mode:"brief"})).engine).toBe("qwen3-tts");await awaitCurrentPlayback();
});
test("R2 env clone rate never replaces edge announce mode on the shortcut",async()=>{
 cloneFixture();process.env.QA_VOICE_TTS_VOICE="fixture";
 for(const rate of ["+20%",""]) {process.env.QA_VOICE_TTS_RATE=rate;await speak("hello",{mode:"announce"});await awaitCurrentPlayback();}
 expect(synthArgs()).toEqual([["--voice=en-US-AriaNeural","--rate=+10%"],["--voice=en-US-AriaNeural","--rate=+10%"]]);
});
test("R2 saved or env clone rates never replace edge mode on synthesis fallback",async()=>{
 cloneFixture(null);writeFileSync(process.env.VOICELAYER_TTS_SETTINGS_PATH!,JSON.stringify({profiles:{short:{engine:"clone",voice:"fixture",rate:"+20%"}}}));
 for(const rate of [undefined,"", "+50%"]) {if(rate===undefined) delete process.env.QA_VOICE_TTS_RATE;else process.env.QA_VOICE_TTS_RATE=rate;await speak("hello",{mode:"announce"});await awaitCurrentPlayback();}
 expect(synthArgs().map(a=>a[1])).toEqual(["--rate=+10%","--rate=+10%","--rate=+10%"]);
});
test("R4 a disappeared configured clone falls back with warning, but a mandate fails closed",async()=>{
 cloneFixture();writeFileSync(process.env.VOICELAYER_TTS_SETTINGS_PATH!,JSON.stringify({profiles:{short:{engine:"clone",voice:"missing"}}}));
 const logs=spyOn(console,"error").mockImplementation(()=>{});spies.push(logs);
 expect((await speak("hello")).engine).toBe("edge-tts");await awaitCurrentPlayback();
 expect(synthArgs()[0][0]).toBe("--voice=en-US-JennyNeural");
 expect(logs.mock.calls.some(([line])=>String(line).includes("missing") && String(line).includes("falling back"))).toBe(true);
 process.env.QA_VOICE_TTS_REQUIRE_CLONE="1";
 await expect(speak("hello")).rejects.toBeInstanceOf(VoiceProfileUnavailableError);
 expect(synthArgs()).toHaveLength(1);
});

test("preview latency names the actual fallback engine at the first player spawn", async()=>{
 cloneFixture(null);
 writeFileSync(process.env.VOICELAYER_TTS_SETTINGS_PATH!,JSON.stringify({profiles:{long:{engine:"clone",voice:"fixture"}}}));
 await speak("hello preview",{profile:"long",measurementOrigin:"preview"});await awaitCurrentPlayback();
 expect(readTTSControlsStatus().profiles.long.last_first_audio).toEqual({engine:"edge-tts",origin:"preview",fallback:true});
});

test("explicit clone voice ignores saved edge rate but honors explicit and env rates",async()=>{
 cloneFixture();writeFileSync(process.env.VOICELAYER_TTS_SETTINGS_PATH!,JSON.stringify({profiles:{short:{engine:"edge",voice:"en-US-JennyNeural",rate:"+20%"}}}));
 await speak("hello",{voice:"fixture",mode:"brief"});await awaitCurrentPlayback();
 expect(argv.some(a=>a.includes("-af"))).toBe(false);
 argv=[];
 await speak("hello",{voice:"fixture",rate:"+30%"});await awaitCurrentPlayback();
 expect(argv.find(a=>a.includes("-af"))).toContain("atempo=1.3");
 argv=[];process.env.QA_VOICE_TTS_RATE="+40%";
 await speak("hello",{voice:"fixture"});await awaitCurrentPlayback();
 expect(argv.find(a=>a.includes("-af"))).toContain("atempo=1.4");
});

// Exercise the streaming runtime, including its actual synthesis argv (not just the resolver).
test("speak_text saved LONG profile selects edge engine, voice and rate",async()=>{
 writeFileSync(process.env.VOICELAYER_TTS_SETTINGS_PATH!,JSON.stringify({profiles:{long:{engine:"edge",voice:"en-US-AriaNeural",rate:"+20%"}}}));
 const clone=spyOn(qwen,"synthesizeCloned").mockResolvedValue(Buffer.from("audio"));spies.push(clone);
 await speakText("A saved long profile.","long").done;
 expect(synthArgs()).toEqual([["--voice=en-US-AriaNeural","--rate=+20%"]]);
 expect(clone).not.toHaveBeenCalled();
});
test("speak_text AUTO uses SHORT at the saved threshold and LONG above it",async()=>{
 writeFileSync(process.env.VOICELAYER_TTS_SETTINGS_PATH!,JSON.stringify({short_limit_chars:10,profiles:{short:{engine:"edge",voice:"en-US-GuyNeural",rate:"-10%"},long:{engine:"edge",voice:"en-US-AriaNeural",rate:"+20%"}}}));
 recordFirstAudio("long", 9999);
 await speakText("0123456789","auto").done;
 expect(readTTSControlsStatus().profiles.long.last_first_audio_ms).toBe(9999);
 expect(readTTSControlsStatus().profiles.short.last_first_audio).toMatchObject({engine:"edge-tts",origin:"speak"});
 await speakText("01234567890","auto").done;
 expect(readTTSControlsStatus().profiles.long.last_first_audio_ms).not.toBe(9999);
 expect(synthArgs()).toEqual([["--voice=en-US-GuyNeural","--rate=-10%"],["--voice=en-US-AriaNeural","--rate=+20%"]]);
});
test("speak_text rereads saved profiles and legacy environment overrides",async()=>{
 writeFileSync(process.env.VOICELAYER_TTS_SETTINGS_PATH!,JSON.stringify({profiles:{long:{engine:"edge",voice:"en-US-AriaNeural",rate:"+20%"}}}));
 await speakText("First read.","long").done;
 writeFileSync(process.env.VOICELAYER_TTS_SETTINGS_PATH!,JSON.stringify({profiles:{long:{engine:"edge",voice:"en-US-GuyNeural",rate:"-10%"}}}));
 await speakText("Second read.","long").done;
 process.env.QA_VOICE_TTS_VOICE="en-US-AndrewNeural";process.env.QA_VOICE_TTS_RATE="+30%";
 await speakText("Third read.","long").done;
 expect(synthArgs()).toEqual([["--voice=en-US-AriaNeural","--rate=+20%"],["--voice=en-US-GuyNeural","--rate=-10%"],["--voice=en-US-AndrewNeural","--rate=+30%"]]);
});
test("speak_text saved LONG clone uses Qwen3 and applies its rate before playback",async()=>{
 cloneFixture();writeFileSync(process.env.VOICELAYER_TTS_SETTINGS_PATH!,JSON.stringify({profiles:{long:{engine:"clone",voice:"fixture",rate:"+20%"}}}));
 await speakText("Read the entire selection.","long").done;
 expect(qwen.synthesizeCloned).toHaveBeenCalledWith("Read the entire selection.","fixture",expect.any(AbortSignal));
 expect(synthArgs()).toHaveLength(0);
 expect(argv.find(a=>a.includes("-af") && a.includes("atempo=1.2"))).toBeDefined();
});
test("speak_text unavailable clone falls back to its edge voice without the saved clone rate",async()=>{
 cloneFixture(null);writeFileSync(process.env.VOICELAYER_TTS_SETTINGS_PATH!,JSON.stringify({profiles:{long:{engine:"clone",voice:"fixture",rate:"+20%"}}}));
 const logs=spyOn(console,"error").mockImplementation(()=>{});spies.push(logs);
 const events: any[]=[];spies.push(spyOn(socket,"broadcast").mockImplementation(e=>{events.push(e);}));
 await speakText("Read this selection.","long").done;
 expect(synthArgs()).toEqual([["--voice=en-US-AriaNeural","--rate=+0%"]]);
 expect(events.some(e=>e.type==="state" && e.text==="Read this selection." && e.voice==="en-US-AriaNeural")).toBe(true);
 expect(logs.mock.calls.some(([line])=>String(line).includes("falling back to edge-tts"))).toBe(true);
});
test("speak_text disappeared clone falls back to default edge, but a mandate rejects",async()=>{
 cloneFixture();writeFileSync(process.env.VOICELAYER_TTS_SETTINGS_PATH!,JSON.stringify({profiles:{long:{engine:"clone",voice:"missing",rate:"+20%"}}}));
 await speakText("Read this selection.","long").done;
 expect(synthArgs()).toEqual([["--voice=en-US-JennyNeural","--rate=+0%"]]);
 expect(resolveLongReadProfile("long", "Read this selection.")).toMatchObject({engine:"edge", requestedClone:true});
 expect(readTTSControlsStatus().profiles.long.last_first_audio).toEqual({engine:"edge-tts",origin:"speak",fallback:true});
 process.env.QA_VOICE_TTS_REQUIRE_CLONE="1";
 expect(()=>speakText("Read this selection.","long")).toThrow(VoiceProfileUnavailableError);
 expect(synthArgs()).toHaveLength(1);
});
test("speak_text mandated clone synthesis failure never downgrades to edge",async()=>{
 cloneFixture(null);process.env.QA_VOICE_TTS_REQUIRE_CLONE="1";
 writeFileSync(process.env.VOICELAYER_TTS_SETTINGS_PATH!,JSON.stringify({profiles:{long:{engine:"clone",voice:"fixture"}}}));
 const events: any[]=[];spies.push(spyOn(socket,"broadcast").mockImplementation(e=>{events.push(e);}));
 await speakText("Read this selection.","long").done;
 expect(qwen.synthesizeCloned).toHaveBeenCalled();
 expect(synthArgs()).toHaveLength(0);
 expect(events.some(e=>e.type==="error" && e.message.includes("Refusing to fall back"))).toBe(true);
});

test("speak_text saved clone rate below minus fifty percent chains tempo filters",async()=>{
 cloneFixture();writeFileSync(process.env.VOICELAYER_TTS_SETTINGS_PATH!,JSON.stringify({profiles:{long:{engine:"clone",voice:"fixture",rate:"-75%"}}}));
 await speakText("Read the entire selection.","long").done;
 expect(argv.find(a=>a.includes("-af") && a.includes("atempo=0.5,atempo=0.5"))).toBeDefined();
});


test("preview_tts_profile clone with non-zero rate survives stale PATH ffmpeg and ffprobe", async () => {
 writeFileSync(process.env.VOICELAYER_TTS_SETTINGS_PATH!,JSON.stringify({profiles:{long:{engine:"clone",voice:"fixture",rate:"+20%"}}}));
 spies.push(spyOn(qwen,"loadProfile").mockReturnValue({name:"fixture",engine:"qwen3-tts"} as never),
   spyOn(xtts,"isXTTSAvailable").mockReturnValue(false), spyOn(f5,"isF5TTSAvailable").mockReturnValue(false),
   spyOn(qwen,"synthesizeCloned").mockResolvedValue(Buffer.from("clone audio")));
 const commands: string[][] = [];
 const sync = (cmd: string[]) => {
   commands.push([...cmd]);
   if (cmd[0] === "which") return {exitCode:0, stdout:Buffer.from(`/usr/local/bin/${cmd[1]}`), stderr:Buffer.alloc(0)};
   if (cmd[0] === "ffprobe" || cmd[0].startsWith("/usr/local/bin/ff")) throw Object.assign(new Error("Bad CPU type"), {code:"EBADARCH"});
   if (cmd[0] === "/opt/homebrew/bin/ffmpeg" && cmd.includes("-af")) writeFileSync(cmd.at(-1)!, "adjusted clone");
   return {exitCode:0, stdout:Buffer.from(cmd.includes("-show_entries") ? "1.0" : ""), stderr:Buffer.alloc(0)};
 };
 spies.push(spyOn(Bun,"spawnSync").mockImplementation(sync as never));
 spies.push(spyOn(Bun,"spawn").mockImplementation(((cmd: string[]) => {
   commands.push([...cmd]);
   if (cmd[0] === "which") return {pid:99000, exited:Promise.resolve(0), stdout:new Blob([`/usr/local/bin/${cmd[1]}`]).stream(), kill(){}};
   if (cmd[0].startsWith("/usr/local/bin/ff")) throw Object.assign(new Error("Bad CPU type"), {code:"EBADARCH"});
   if (cmd[0] === "/opt/homebrew/bin/ffmpeg" && cmd.at(-1)?.endsWith(".mp3")) writeFileSync(cmd.at(-1)!, "converted");
   return {pid:99001, exited:Promise.resolve(0), stdout:new Blob([new Uint8Array([0,0])]).stream(), kill(){}};
 }) as never));
 const result = await handleSocketCommand({cmd:"preview_tts_profile", profile:"long"});
 expect(result).toMatchObject({outcome:"accept"});
 const read = speakText("A long clone at the configured rate.", "long");
 expect(await read.completion).toEqual({});
 expect(commands.some(cmd => cmd[0] === "/opt/homebrew/bin/ffprobe" && cmd.includes("-show_entries"))).toBe(true);
 expect(commands.some(cmd => cmd[0] === "/opt/homebrew/bin/ffmpeg" && cmd.includes("-af"))).toBe(true);
 expect(commands.some(cmd => cmd[0] === "ffprobe" || cmd[0] === "ffmpeg")).toBe(false);
});

test("Hebrew Ask uses Hila under the default Edge voice", async () => {
 const logs = spyOn(console, "error").mockImplementation(() => {}); spies.push(logs);
 const result = await speak("האם אפשר להמשיך?", { mode: "converse" });
 await awaitCurrentPlayback();
 expect(result.voice).toBe("he-IL-HilaNeural");
 expect(synthArgs()).toEqual([["--voice=he-IL-HilaNeural", "--rate=+0%"]]);
 expect(logs.mock.calls.some(([line]) => String(line).includes("first_audio_ms=") && String(line).includes("voice=he-IL-HilaNeural"))).toBe(true);
});

test("Hebrew Ask preserves a selected clone and never routes it to Hila", async () => {
 cloneFixture();
 writeFileSync(process.env.VOICELAYER_TTS_SETTINGS_PATH!, JSON.stringify({ profiles: { short: { engine: "clone", voice: "fixture" } } }));
 const result = await speak("האם אפשר להמשיך?", { mode: "converse", textOnlyOnSynthesisFailure: new AbortController().signal });
 await awaitCurrentPlayback();
 expect(qwen.synthesizeCloned).toHaveBeenCalledWith("האם אפשר להמשיך?", "fixture", expect.any(AbortSignal));
 expect(result).toMatchObject({ engine: "qwen3-tts", voice: "fixture" });
 expect(synthArgs()).toHaveLength(0);
});
