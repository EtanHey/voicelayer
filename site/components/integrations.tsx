"use client";

import Image from "next/image";
import { motion } from "framer-motion";
import { CopyBlock } from "./shared/copy-block";

const CLIENTS = [
  { name: "Claude Code", logo: "/logos/claude.svg" },
  { name: "Cursor", logo: "/logos/cursor.svg" },
  { name: "Zed", logo: "/logos/zed.svg" },
  { name: "VS Code", logo: "/logos/vscode.svg" },
  { name: "Codex", logo: "/logos/openai.svg" },
  { name: "Kiro", logo: "/logos/kiro.svg" },
  { name: "Gemini CLI", logo: "/logos/gemini.svg" },
];

const SETUP_STEPS = [
  { num: "01", text: "Install the CLI and MCP server", cmd: "brew install etanhey/layers/voicelayer" },
  { num: "02", text: "Install the VoiceBar app", cmd: "brew install --cask etanhey/layers/voicebar" },
  { num: "03", text: "Configure the hotkey and MCP", cmd: "voicelayer setup" },
];

export function Integrations() {
  return (
    <section className="py-20 pb-24 text-center">
      <div className="mx-auto max-w-[960px] px-6">
        <div className="text-[11px] uppercase tracking-[0.12em] text-accent mb-3 font-medium">
          Works with
        </div>
        <h2 className="font-display text-[clamp(26px,3.5vw,36px)] font-semibold tracking-[-0.025em] mb-14 leading-[1.15]">
          Any MCP client
        </h2>

        <motion.div
          initial={{ opacity: 0, y: 12 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true }}
          className="flex justify-center gap-10 flex-wrap mb-16 max-md:gap-6"
        >
          {CLIENTS.map((c) => (
            <div
              key={c.name}
              className="flex flex-col items-center gap-2.5 hover:-translate-y-[3px] transition-transform"
            >
              <div className="w-[52px] h-[52px] rounded-xl bg-bg-card border border-border flex items-center justify-center p-[11px] hover:border-border-hover transition-[border-color]">
                <Image
                  src={c.logo}
                  alt={c.name}
                  width={30}
                  height={30}
                  className="w-full h-full object-contain"
                />
              </div>
              <span className="text-xs text-text-dim">{c.name}</span>
            </div>
          ))}
        </motion.div>

        <div id="setup" className="scroll-mt-28">
          <div className="text-[11px] uppercase tracking-[0.12em] text-accent mb-3 font-medium mt-4">
            Getting started
          </div>
          <h2 className="font-display text-[clamp(26px,3.5vw,36px)] font-semibold tracking-[-0.025em] mb-4 leading-[1.15]">
            Set up VoiceBar on macOS
          </h2>
          <p className="mx-auto mb-8 max-w-[540px] text-sm text-text-secondary">
            Start with the <a href="/docs" className="text-accent underline">setup guide</a>{" "}
            to add the Homebrew tap. For local dictation, install whisper.cpp and
            download a model before running setup.
          </p>

          <motion.div
            initial={{ opacity: 0, y: 12 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            className="grid grid-cols-1 min-[900px]:grid-cols-3 gap-4"
          >
            {SETUP_STEPS.map((s) => (
              <div key={s.num} className="min-w-0 text-left flex flex-col">
                <div className="font-mono text-[13px] font-medium text-accent mb-2.5">
                  {s.num}
                </div>
                <p className="text-sm text-text-secondary leading-[1.6] font-light mb-2.5">
                  {s.text}
                </p>
                <div className="mt-auto">
                  <CopyBlock text={s.cmd} fullWidth />
                </div>
              </div>
            ))}
          </motion.div>
          <p className="mt-6 text-sm text-text-secondary">
            Open VoiceBar and follow the permission prompts. Hold F5 to speak,
            then release to transcribe into the active field.
          </p>
        </div>
      </div>
    </section>
  );
}
