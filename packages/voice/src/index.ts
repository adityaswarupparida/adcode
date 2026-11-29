import type { SessionController } from "@adcode/core"
import { firstAvailableSpeaker } from "./adapters/fallback"
import { createKokoroSpeaker } from "./adapters/kokoro"
import { createCommandMicrophone } from "./adapters/microphone"
import { createSaySpeaker } from "./adapters/say"
import { createWhisperTranscriber } from "./adapters/whisper"
import { createVoice } from "./voice"

export * from "./audio"
export * from "./speakable"
export * from "./narrator"
export * from "./voice"
export * from "./adapters/microphone"
export * from "./adapters/whisper"
export * from "./adapters/say"
export * from "./adapters/kokoro"
export * from "./adapters/player"
export * from "./adapters/fallback"

// Voice on this machine: the default microphone, whisper.cpp, and Kokoro, with macOS
// `say` if Kokoro can't load. ADCODE_WHISPER_MODEL and ADCODE_KOKORO_VOICE override
// the Whisper model file and the Kokoro voice.
export function createLocalVoice(controller: SessionController) {
  return createVoice({
    controller,
    microphone: createCommandMicrophone(),
    transcriber: createWhisperTranscriber(process.env.ADCODE_WHISPER_MODEL),
    speaker: firstAvailableSpeaker([createKokoroSpeaker(process.env.ADCODE_KOKORO_VOICE), createSaySpeaker()]),
  })
}
