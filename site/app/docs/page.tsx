import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "VoiceLayer setup guide for macOS",
  description: "Install VoiceBar, set up local Whisper transcription and try F5 dictation.",
  alternates: { canonical: "/docs" },
  openGraph: { title: "VoiceLayer setup guide for macOS", url: "/docs" },
};

export default function Docs() {
  return (
    <main className="mx-auto max-w-[720px] px-6 py-16 leading-relaxed text-text-secondary">
      <a className="text-accent underline" href="/">Back to VoiceLayer</a>
      <h1 className="mt-10 mb-5 font-display text-4xl font-semibold text-text">
        Set up VoiceBar on macOS
      </h1>
      <p>
        For F5 dictation, install both the VoiceLayer command line tools and the
        VoiceBar app. The npm package alone does not install VoiceBar. For MCP
        setup without the app, see the{" "}
        <a className="text-accent underline" href="https://github.com/EtanHey/voicelayer#install">
          package instructions
        </a>.
      </p>

      <h2 className="mt-10 mb-3 font-display text-2xl text-text">1. Install with Homebrew</h2>
      <p>
        Run these commands in Terminal. Trusting the tap allows Homebrew to load
        its current and future formulae, casks and commands. If Homebrew does
        not recognize <code>trust</code>, update Homebrew first.
      </p>
      <pre
        role="region"
        aria-label="Homebrew installation commands"
        tabIndex={0}
        className="my-4 overflow-x-auto rounded-xl bg-bg-card p-4 font-mono text-[13px] sm:text-sm whitespace-pre-wrap [overflow-wrap:anywhere] text-text"
      >
        <code>{`brew tap etanhey/layers
brew trust etanhey/layers
brew install etanhey/layers/voicelayer
brew install --cask etanhey/layers/voicebar`}</code>
      </pre>

      <h2 className="mt-10 mb-3 font-display text-2xl text-text">2. Prepare local transcription</h2>
      <p>
        Install whisper.cpp and download the large-v3-turbo model (about 1.5 GB)
        if you don’t already have it. Skip the download if the file is present.
      </p>
      <pre
        role="region"
        aria-label="Whisper model commands"
        tabIndex={0}
        className="my-4 overflow-x-auto rounded-xl bg-bg-card p-4 font-mono text-[13px] sm:text-sm whitespace-pre-wrap [overflow-wrap:anywhere] text-text"
      >
        <code>{`brew install whisper-cpp
mkdir -p ~/.cache/whisper
curl -fL --no-clobber \\
  -o ~/.cache/whisper/ggml-large-v3-turbo.bin \\
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin`}</code>
      </pre>
      <p>
        Whisper runs on your Mac. A configured Wispr Flow fallback sends audio
        to the cloud. Spoken replies can send text to edge-tts, including when
        a local Qwen3 voice is unavailable.
      </p>

      <h2 className="mt-10 mb-3 font-display text-2xl text-text">3. Finish setup and try F5</h2>
      <p>
        Run <code className="text-text">voicelayer setup</code> to configure
        the hotkey and connect a detected agent. Follow the prompts for
        Microphone, Accessibility and Input Monitoring. Open VoiceBar, place
        your cursor in an editable field, hold F5 while you speak and release
        it to transcribe.
      </p>
      <p className="mt-4">
        If F5 does nothing, check the permissions in System Settings under
        Privacy &amp; Security, then use Restart dictation listener in VoiceBar
        Settings under General.
        If recording works but transcription fails, check that the model
        download finished and that the filename matches the command above.
      </p>
      <a className="mt-10 inline-block text-accent underline" href="/#setup">
        Return to setup
      </a>
    </main>
  );
}
