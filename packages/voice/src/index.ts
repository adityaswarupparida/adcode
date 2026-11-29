import type { SessionController } from "@adcode/core"
import { firstAvailableSpeaker } from "./adapters/fallback"
import { createHeadphoneCheck } from "./adapters/headphones"
import { createKokoroSpeaker } from "./adapters/kokoro"
import { createCommandMicrophone } from "./adapters/microphone"
import { createCommandPlayer } from "./adapters/player"
import { createSaySpeaker } from "./adapters/say"
import { createWhisperTranscriber } from "./adapters/whisper"
import { createVoice } from "./voice"

export * from "./audio"
export * from "./speakable"
export * from "./narrator"
export * from "./permission"
export * from "./interruption"
export * from "./voice"
export * from "./adapters/microphone"
export * from "./adapters/whisper"
export * from "./adapters/say"
export * from "./adapters/kokoro"
export * from "./adapters/player"
export * from "./adapters/fallback"
export * from "./adapters/headphones"

// Voice on this machine: the default microphone, whisper.cpp, Kokoro (macOS `say` if it
// can't load), and ffmpeg or the system's player. ADCODE_WHISPER_MODEL and
// ADCODE_KOKORO_VOICE override the Whisper model file and the Kokoro voice, and
// ADCODE_VOICE_HEADPHONES=1 or 0 whether the user can talk over it.
export function createLocalVoice(controller: SessionController) {
  return createVoice({
    controller,
    microphone: createCommandMicrophone(),
    transcriber: createWhisperTranscriber(process.env.ADCODE_WHISPER_MODEL),
    speaker: firstAvailableSpeaker([createKokoroSpeaker(process.env.ADCODE_KOKORO_VOICE), createSaySpeaker()]),
    player: createCommandPlayer(),
    headphones: createHeadphoneCheck(),
  })
}
