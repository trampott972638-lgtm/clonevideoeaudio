export type SpeechVersion = "v2" | "v4";
export const SPEECH_MODELS = {
  v2: { id: "eleven_multilingual_v2", maxText: 10000 },
  // The dialogue endpoint recommends <= 2,000 characters for reliable output.
  // Never split automatically into additional paid generations.
  v4: { id: "eleven_v4", maxText: 2000 },
} as const;
