// Whether speech plays on headphones, where the microphone can't hear it. Only then can
// the microphone stay on while Ade talks, so the user can interrupt by talking.

// A system_profiler audio report, reduced to the fields read here.
type AudioReport = { SPAudioDataType?: { _items?: Record<string, unknown>[] }[] }

const HEADPHONE_NAME = /headphone|headset|airpods|earpods|earbuds|buds|beats/i
const SPEAKER_NAME = /speaker|display|hdmi|tv/i

// ADCODE_VOICE_HEADPHONES=1 or 0 overrides the check, which only macOS can make.
export function createHeadphoneCheck(): () => Promise<boolean> {
  return async () => {
    const forced = process.env.ADCODE_VOICE_HEADPHONES
    if (forced === "1" || forced === "0") return forced === "1"
    if (process.platform !== "darwin") return false
    const proc = Bun.spawn(["system_profiler", "SPAudioDataType", "-json"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" })
    const report = await new Response(proc.stdout).json().catch(() => ({}))
    return headphonesInReport(report as AudioReport)
  }
}

// Bluetooth outputs count as headphones unless named as speakers, since that's what
// they almost always are at a desk.
export function headphonesInReport(report: AudioReport): boolean {
  const devices = (report.SPAudioDataType ?? []).flatMap((group) => group._items ?? [])
  const output = devices.find((device) => device.coreaudio_default_audio_output_device === "spaudio_yes")
  const name = typeof output?._name === "string" ? output._name : ""
  if (!output || SPEAKER_NAME.test(name)) return false
  return HEADPHONE_NAME.test(name) || output.coreaudio_device_transport === "coreaudio_device_type_bluetooth"
}
