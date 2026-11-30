import { logActivity } from '@/lib/api';

export interface CardContent {
  /** Small label at the top, e.g. "CAMPUS LEAGUE · WEEK 2" */
  kicker: string;
  /** Main line, e.g. "I'm #2 in Econ Club" */
  title: string;
  /** The big number, e.g. "+14.2%" */
  big: string;
  /** Under the big number */
  bigLabel: string;
  /** Up to 4 short lines */
  lines: string[];
  /** Invite link printed at the bottom */
  invite?: string;
  /** For analytics */
  kind: 'league' | 'simulator' | 'progress';
}

const W = 1080;
const H = 1920;

function wrap(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const words = text.split(' ');
  const out: string[] = [];
  let line = '';
  for (const w of words) {
    const test = line ? `${line} ${w}` : w;
    if (ctx.measureText(test).width > maxWidth && line) {
      out.push(line);
      line = w;
    } else line = test;
  }
  if (line) out.push(line);
  return out;
}

/** Draws a 1080x1920 story card (TikTok / Instagram / Snapchat size). */
export async function renderCard(c: CardContent): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  const font = (w: number, s: number) => `${w} ${s}px Inter, system-ui, -apple-system, "Segoe UI", sans-serif`;

  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, '#0a0a0a');
  g.addColorStop(1, '#262626');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);

  const pad = 96;
  ctx.fillStyle = '#ffffff';
  ctx.font = font(800, 52);
  ctx.fillText('3X HUNTER', pad, 200);
  ctx.fillStyle = '#a3a3a3';
  ctx.font = font(600, 34);
  ctx.fillText(c.kicker.toUpperCase(), pad, 290);

  ctx.fillStyle = '#ffffff';
  ctx.font = font(700, 76);
  let y = 470;
  for (const l of wrap(ctx, c.title, W - pad * 2).slice(0, 3)) {
    ctx.fillText(l, pad, y);
    y += 92;
  }

  y += 120;
  const positive = !c.big.trim().startsWith('-');
  ctx.fillStyle = positive ? '#34d399' : '#f87171';
  ctx.font = font(800, 220);
  ctx.fillText(c.big, pad - 8, y + 120);
  ctx.fillStyle = '#d4d4d4';
  ctx.font = font(500, 40);
  ctx.fillText(c.bigLabel, pad, y + 200);

  y += 330;
  ctx.font = font(500, 44);
  for (const l of c.lines.slice(0, 4)) {
    ctx.fillStyle = '#404040';
    ctx.fillRect(pad, y - 4, W - pad * 2, 2);
    ctx.fillStyle = '#e5e5e5';
    for (const part of wrap(ctx, l, W - pad * 2).slice(0, 2)) {
      y += 70;
      ctx.fillText(part, pad, y);
    }
    y += 40;
  }

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(pad, H - 330, W - pad * 2, 170);
  ctx.fillStyle = '#0a0a0a';
  ctx.font = font(700, 44);
  ctx.fillText('Think you can beat me?', pad + 48, H - 255);
  ctx.font = font(500, 34);
  ctx.fillText(c.invite ? c.invite.replace(/^https?:\/\//, '') : '3x Hunter', pad + 48, H - 195);

  ctx.fillStyle = '#737373';
  ctx.font = font(400, 28);
  ctx.fillText('Simulated results. Educational, not investment advice.', pad, H - 80);

  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not draw the card.'))), 'image/png'));
}

/** Opens the phone share sheet with the image when supported; otherwise downloads it. */
export async function shareCard(c: CardContent): Promise<'shared' | 'downloaded' | 'cancelled'> {
  const blob = await renderCard(c);
  const file = new File([blob], `3x-hunter-${c.kind}.png`, { type: 'image/png' });
  const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
  if (nav.share && nav.canShare?.({ files: [file] })) {
    try {
      await nav.share({ files: [file], text: c.invite ? `Think you can beat me? ${c.invite}` : undefined });
      logActivity('card_shared', { kind: c.kind, via: 'share' });
      return 'shared';
    } catch {
      return 'cancelled';
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  logActivity('card_shared', { kind: c.kind, via: 'download' });
  return 'downloaded';
}
