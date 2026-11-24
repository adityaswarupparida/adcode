import type { SessionController } from "@adcode/core"
import { createCommandMicrophone } from "./adapters/microphone"
import { createSaySpeaker } from "./adapters/say"
import { createWhisperTranscriber } from "./adapters/whisper"
import { createVoice } from "./voice"

export * from "./audio"
export * from "./speakable"
export * from "./voice"
export * from "./adapters/microphone"
export * from "./adapters/whisper"
export * from "./adapters/say"

// Voice on this machine: the default microphone, whisper.cpp, and macOS `say`.
// ADCODE_WHISPER_MODEL points at a different Whisper model file.
export function createLocalVoice(controller: SessionController) {
  return createVoice({
    controller,
    microphone: createCommandMicrophone(),
    transcriber: createWhisperTranscriber(process.env.ADCODE_WHISPER_MODEL),
    speaker: createSaySpeaker(),
  })
}
