/* eslint-disable no-await-in-loop -- Seek and compare each reference frame sequentially without playing or uploading the video. */
import type { ReactionPicture } from './types';

// Self-contained for serialization into the account page. Keep only a local
// three-frame signature and JPEG preview; never persist/upload the video file.
export async function prepareReactionVideo(
  blob: Blob,
  reference?: ReactionPicture,
): Promise<Omit<ReactionPicture, 'name'> & { matches: boolean }> {
  if (!blob || blob.size <= 0 || blob.size > 50 * 1024 * 1024)
    throw new Error('请选择不超过50MB的视频');
  const video = document.createElement('video');
  const url = URL.createObjectURL(blob);
  video.muted = true;
  video.preload = 'auto';
  video.playsInline = true;
  const deadline = Date.now() + 15_000;
  const wait = (event: string, action: () => void) =>
    new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      let done: () => void;
      let failed: () => void;
      let frameId: number | undefined;
      let seekComplete = false;
      let frameReady = event !== 'seeked' || !video.requestVideoFrameCallback;
      const finish = (error?: Error) => {
        clearTimeout(timer);
        if (frameId !== undefined) video.cancelVideoFrameCallback(frameId);
        video.removeEventListener(event, done);
        video.removeEventListener('error', failed);
        if (error) reject(error);
        else resolve();
      };
      done = () => {
        seekComplete = true;
        if (frameReady) finish();
      };
      failed = () =>
        finish(new Error('无法解码视频，请选择可播放的 MP4、WebM 或 MOV 视频'));
      timer = setTimeout(
        () => finish(new Error('读取视频超时，请选择较小或编码受支持的视频')),
        Math.max(1, deadline - Date.now()),
      );
      if (!frameReady)
        frameId = video.requestVideoFrameCallback(() => {
          frameReady = true;
          if (seekComplete) finish();
        });
      video.addEventListener(event, done, { once: true });
      video.addEventListener('error', failed, { once: true });
      try {
        action();
      } catch {
        failed();
      }
    });
  try {
    await wait('loadeddata', () => {
      video.src = url;
      video.load();
    });
    const width = video.videoWidth;
    const height = video.videoHeight;
    const { duration } = video;
    if (
      !Number.isFinite(duration) ||
      duration <= 0 ||
      duration > 86_400 ||
      !width ||
      !height ||
      width * height > 40_000_000
    )
      throw new Error('视频时长或画面尺寸无效，请重新选择视频');
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('无法读取视频画面');
    const frames: number[][] = [];
    let preview = '';
    let matches = Boolean(
      reference?.frames?.length === 3 &&
        reference.duration &&
        Math.abs(duration - reference.duration) <=
          Math.max(0.25, duration * 0.01) &&
        Math.abs(
          Math.log(width / height / (reference.width / reference.height)),
        ) < 0.03,
    );
    for (const [index, fraction] of [0.1, 0.5, 0.9].entries()) {
      const at = duration * fraction;
      if (Math.abs(video.currentTime - at) > 0.001)
        await wait('seeked', () => {
          video.currentTime = at;
        });
      canvas.width = 32;
      canvas.height = 32;
      context.drawImage(video, 0, 0, 32, 32);
      const rgba = context.getImageData(0, 0, 32, 32).data;
      const pixels: number[] = [];
      let squared = 0;
      const blocks = Array.from({ length: 16 }, () => 0);
      for (let pixel = 0; pixel < 1024; pixel += 1) {
        const block =
          Math.floor(pixel / 32 / 8) * 4 + Math.floor((pixel % 32) / 8);
        for (let channel = 0; channel < 3; channel += 1) {
          const value = rgba[pixel * 4 + channel];
          pixels.push(value);
          if (matches) {
            const error =
              (value - reference!.frames![index][pixel * 3 + channel]) ** 2;
            squared += error;
            blocks[block] += error;
          }
        }
      }
      if (
        matches &&
        (squared / 3072 > 81 || blocks.some(value => value / 192 > 324))
      )
        matches = false;
      frames.push(pixels);
      if (index === 0) {
        const scale = Math.min(1, 240 / Math.max(width, height));
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        preview = canvas.toDataURL('image/jpeg', 0.8);
      }
    }
    return {
      width,
      height,
      duration,
      frames,
      pixels: frames[0],
      preview,
      matches,
    };
  } finally {
    video.pause();
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}
