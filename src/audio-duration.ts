// Browser metadata is cheap for uploads; WebM recordings may omit it. Decode
// locally only as a fallback, without uploading or playing the recording.
export async function audioDuration(
  file: File,
  url: string,
  video = false,
): Promise<number | null> {
  const metadata = await new Promise<number | null>((resolve) => {
    const audio = video ? document.createElement("video") : new Audio();
    const finish = (value: number | null) => {
      clearTimeout(timer);
      audio.onloadedmetadata = null;
      audio.onerror = null;
      audio.removeAttribute("src");
      audio.load();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 2500);
    audio.onloadedmetadata = () =>
      finish(
        Number.isFinite(audio.duration) && audio.duration > 0
          ? audio.duration
          : null,
      );
    audio.onerror = () => finish(null);
    audio.preload = "metadata";
    audio.src = url;
  });
  if (metadata !== null) return metadata;
  // Unsupported video containers are inspected by FFprobe on the server.
  // Avoid decoding an entire video into Web Audio just to obtain duration.
  if (video) return null;
  let context: AudioContext | undefined;
  try {
    context = new AudioContext();
    const decoded = await context.decodeAudioData(await file.arrayBuffer());
    return Number.isFinite(decoded.duration) && decoded.duration > 0
      ? decoded.duration
      : null;
  } catch {
    return null;
  } finally {
    await context?.close().catch(() => {});
  }
}
