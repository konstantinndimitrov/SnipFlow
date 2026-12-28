import { BufferTarget, MediaStreamAudioTrackSource, Mp4OutputFormat, Output, QUALITY_HIGH } from 'mediabunny';
import { ensureAac } from './export.js';

/** Starts recording the microphone; call the result to stop and get the file. */
export async function recordVoice() {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const stopMic = () => stream.getTracks().forEach(t => t.stop());
  try {
    await ensureAac();
    const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });
    output.addAudioTrack(new MediaStreamAudioTrackSource(stream.getAudioTracks()[0], { codec: 'aac', quality: QUALITY_HIGH }));
    await output.start();
    return async () => {
      try {
        await output.finalize();
      } finally {
        stopMic();
      }
      return new File([output.target.buffer], 'Voiceover.m4a', { type: 'audio/mp4' });
    };
  } catch (e) {
    stopMic();
    throw e;
  }
}
