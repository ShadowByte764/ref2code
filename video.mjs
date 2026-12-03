import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { open, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { timecode } from './public/prompt.mjs';

const exec = promisify(execFile);
const mp4Brands = /^(isom|iso[2-9]|mp4[12]|avc1|dash|M4V |M4VH|M4VP|MSNV|cmf[cfsv]|hev1|hvc1|F4V )$/;
export const MAX_SECONDS = 60;
export const MAX_BYTES = 100 * 1024 * 1024;

export class AppError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function hasMp4Brand(path) {
  const handle = await open(path, 'r');
  try {
    const header = Buffer.alloc(128 * 1024);
    const { bytesRead } = await handle.read(header);
    for (let offset = 0; offset + 8 <= bytesRead;) {
      const length = header.readUInt32BE(offset);
      if (length < 8 || offset + length > bytesRead) break;
      if (header.toString('latin1', offset + 4, offset + 8) === 'ftyp') {
        if (length < 16) return false;
        const major = header.toString('latin1', offset + 8, offset + 12);
        if (major === 'qt  ' || /^3g/i.test(major)) return false;
        if (mp4Brands.test(major)) return true;
        for (let brand = offset + 16; brand + 4 <= offset + length; brand += 4) {
          if (mp4Brands.test(header.toString('latin1', brand, brand + 4))) return true;
        }
        return false;
      }
      offset += length;
    }
    return false;
  } finally {
    await handle.close();
  }
}

const movInput = path => ['-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0', '-i', path];
const encode = ['-preset', 'veryfast', '-crf', '26', '-pix_fmt', 'yuv420p', '-threads', '4'];
function badVideo() {
  return new AppError(422, 'Файл повреждён или в нём нет читаемого видео. Экспортируй ролик заново в MP4 и попробуй ещё раз.', 'BAD_VIDEO');
}

function selectExpression(indexes) {
  if (indexes.length === 1) return `eq(n,${indexes[0]})`;
  // Keep the FFmpeg expression tree shallow for a full minute of sampled frames.
  const mid = Math.floor(indexes.length / 2);
  return `(${selectExpression(indexes.slice(0, mid))}+${selectExpression(indexes.slice(mid))})`;
}

export function createVideoTools(env) {
  const ffmpeg = env.FFMPEG_PATH ? resolve(env.FFMPEG_PATH) : 'ffmpeg';
  const ffprobe = env.FFPROBE_PATH ? resolve(env.FFPROBE_PATH) : 'ffprobe';
  async function run(binary, args, signal, cwd) {
    try {
      return await exec(binary, args, { signal, cwd, windowsHide: true, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error.code === 'ENOENT') {
        throw new AppError(503, 'На сервере нужен FFmpeg с ffprobe. Укажи пути к ним по инструкции в README.', 'FFMPEG_MISSING');
      }
      if (error.killed) throw new AppError(422, 'Обработка видео заняла слишком много времени. Экспортируй его в меньшем разрешении.', 'VIDEO_TIMEOUT');
      throw error;
    }
  }

  async function validate(source, preview, signal) {
    if (!await hasMp4Brand(source)) {
      throw new AppError(422, 'Файл повреждён или имеет другой формат. Нужен настоящий MP4 с видеодорожкой.', 'NOT_MP4');
    }
    try {
      const { stdout } = await run(ffprobe, ['-v', 'error', ...movInput(source), '-show_format', '-show_streams', '-of', 'json'], signal);
      const data = JSON.parse(stdout);
      const video = data.streams?.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
      const duration = Math.max(...[data.format?.duration, ...data.streams.filter(stream => ['video', 'audio'].includes(stream.codec_type)).map(stream => stream.duration)]
        .map(Number).filter(seconds => Number.isFinite(seconds) && seconds > 0));
      if (!video?.width || !video?.height || !(duration > 0)) throw badVideo();
      if (duration > MAX_SECONDS) {
        const shown = Math.ceil(duration * 1000) / 1000;
        throw new AppError(422, `Длительность ${timecode(shown)} (${String(shown).replace('.', ',')} с). Обрежь ролик до 60 секунд включительно и загрузи заново.`, 'TOO_LONG');
      }
      const rotation = Number(video.side_data_list?.find(item => 'rotation' in item)?.rotation ?? video.tags?.rotate ?? 0);
      const rotated = Math.abs(rotation) % 180 === 90;
      const [sarWidth, sarHeight] = (video.sample_aspect_ratio ?? '1:1').split(':').map(Number);
      const displayWidth = sarWidth > 0 && sarHeight > 0 ? Math.round(video.width * sarWidth / sarHeight) : video.width;
      const width = rotated ? video.height : displayWidth;
      const height = rotated ? displayWidth : video.height;
      const audio = data.streams.find(stream => stream.codec_type === 'audio');
      // Re-encode the whole stream for browser playback and reject decode failures at any timestamp.
      await run(ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-xerror', '-err_detect', 'explode', ...movInput(source),
        '-map', `0:${video.index}`, ...(audio ? ['-map', `0:${audio.index}`, '-c:a', 'aac', '-b:a', '96k'] : ['-an']),
        '-vf', 'scale=ceil(iw*sar/2)*2:ceil(ih/2)*2,setsar=1,scale=960:960:force_original_aspect_ratio=decrease:force_divisible_by=2',
        '-filter_threads', '2', '-c:v', 'libx264', ...encode, '-sn', '-dn', '-map_metadata', '-1', '-movflags', '+faststart', preview], signal);
      return { duration, width, height, index: video.index };
    } catch (error) {
      if (signal?.aborted || error instanceof AppError) throw error;
      throw badVideo();
    }
  }

  async function frames(source, directory, video, signal) {
    const { stdout } = await run(ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-xerror', ...movInput(source),
      '-map', `0:${video.index}`, '-an', '-filter_threads', '2', '-vf', "setpts=PTS-STARTPTS,scale=192:192:force_original_aspect_ratio=decrease,scdet,metadata=print:file=-", '-f', 'null', '-'], signal);
    const scores = Array.from(stdout.matchAll(/frame:(\d+)\s+pts:\s*\S+\s+pts_time:\s*([\d.eE+-]+)[\t ]*\r?\n((?:[^\n]*=[^\n]*\n)+)/g), match => ({
      index: Number(match[1]), time: Number(match[2]),
      score: Number(/lavfi\.scd\.score=([\d.]+)/.exec(match[3])?.[1] ?? 0),
      difference: Number(/lavfi\.scd\.mafd=([\d.]+)/.exec(match[3])?.[1] ?? 0),
    }));
    if (!scores.length) throw badVideo();
    const windows = sampleFrames(scores, video.duration);
    const selected = [...new Set(windows.flatMap(window => window.frames.map(frame => frame.index)))].sort((a, b) => a - b);
    const expression = selectExpression(selected);
    await run(ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-xerror', ...movInput(source),
      '-map', `0:${video.index}`, '-an', '-filter_threads', '2', '-vf',
      `select='${expression}',scale=ceil(iw*sar/2)*2:ceil(ih/2)*2,setsar=1,scale=400:400:force_original_aspect_ratio=decrease:force_divisible_by=2`,
      '-fps_mode', 'passthrough', '-c:v', 'mjpeg', '-q:v', '4', '-threads', '2', join(directory, 'frame-%04d.jpg')], signal);
    const images = new Map(await Promise.all(selected.map(async (index, position) => {
      const file = `frame-${String(position + 1).padStart(4, '0')}.jpg`;
      return [index, (await readFile(join(directory, file))).toString('base64')];
    })));
    return windows.map(window => ({ ...window, frames: window.frames.map(frame => ({ ...frame, jpeg: images.get(frame.index) })) }));
  }

  return { validate, frames };
}

export function sampleFrames(scores, duration) {
  const windows = [];
  for (let start = 0; start < duration; start += 4) {
    const end = Math.min(start + 4, duration);
    const within = scores.filter(frame => frame.time >= start && (frame.time < end || (end === duration && frame.time <= end + 0.001)));
    const frames = new Map();
    const add = frame => { if (frame) frames.set(frame.index, frame); };
    for (let time = start; time < end; time += 0.5) {
      add(within.find(frame => frame.time >= time) ?? within.at(-1));
    }
    add(within.at(-1));
    if (!frames.size) add(scores.findLast(frame => frame.time <= start) ?? scores[0]);
    const changes = [];
    for (let from = start; from < end; from += 2) {
      const candidates = within.filter(frame => frame.time >= from && frame.time < from + 2 && (frame.score >= 6 || (frame.score >= 2 && frame.difference >= 4)))
        .sort((a, b) => b.score - a.score);
      const strongest = candidates[0];
      const second = strongest && candidates.find(frame => Math.abs(frame.time - strongest.time) >= 0.24);
      for (const change of [strongest, second].filter(Boolean)) {
        changes.push(change);
        add(scores.findLast(frame => frame.time <= change.time - 0.18));
        add(scores[change.index - 1]);
        add(change);
        add(scores.find(frame => frame.time >= change.time + 0.18 && frame.time < end));
      }
    }
    changes.sort((a, b) => a.index - b.index);
    const staticByPixels = Boolean(within.length) && within.every(frame => frame.difference < 0.1);
    windows.push({ index: windows.length, start, end, changes, staticByPixels, frames: [...frames.values()].sort((a, b) => a.index - b.index) });
  }
  return windows;
}
