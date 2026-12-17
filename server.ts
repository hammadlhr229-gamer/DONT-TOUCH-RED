import express from 'express';
import type { Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

interface LeaderboardRecord {
  id: string;
  playerId: string;
  handle: string;
  score: number;
  coins: number;
  maxCombo: number;
  nearMisses: number;
  skinId: string;
  mode: 'classic' | 'daily';
  dailyDate: string | null;
  updatedAt: string;
}

interface StoreData {
  classic: LeaderboardRecord[];
  daily: Record<string, LeaderboardRecord[]>;
  totalRuns: number;
}

const DATA_DIR = path.resolve(__dirname, 'data');
const STORE_PATH = path.join(DATA_DIR, 'leaderboard.json');

function getTodayUtcDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function loadStore(): StoreData {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (fs.existsSync(STORE_PATH)) {
      const raw = fs.readFileSync(STORE_PATH, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<StoreData>;
      return {
        classic: Array.isArray(parsed.classic) ? parsed.classic : [],
        daily: parsed.daily && typeof parsed.daily === 'object' ? parsed.daily : {},
        totalRuns: typeof parsed.totalRuns === 'number' ? parsed.totalRuns : 0,
      };
    }
  } catch (err) {
    console.error('Failed to load leaderboard store, initializing fresh store:', err);
  }
  return { classic: [], daily: {}, totalRuns: 0 };
}

let store: StoreData = loadStore();
let writePending = false;

function persistStore(): void {
  if (writePending) return;
  writePending = true;
  setTimeout(() => {
    writePending = false;
    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }
      const tmpPath = `${STORE_PATH}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), 'utf-8');
      fs.renameSync(tmpPath, STORE_PATH);
    } catch (err) {
      console.error('Failed to persist leaderboard store:', err);
    }
  }, 80);
}

function sortRecords(list: LeaderboardRecord[]): LeaderboardRecord[] {
  return [...list].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.coins !== a.coins) return b.coins - a.coins;
    return a.updatedAt.localeCompare(b.updatedAt);
  });
}

function sanitizeHandle(input: unknown): string {
  if (typeof input !== 'string') return 'RUNNER';
  const cleaned = input.replace(/[^\w\s\-!.]/g, '').trim().slice(0, 16);
  return cleaned.length >= 1 ? cleaned.toUpperCase() : 'RUNNER';
}

function sanitizeId(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const cleaned = input.trim();
  if (!/^[a-zA-Z0-9_-]{6,64}$/.test(cleaned)) return null;
  return cleaned;
}

function toInt(val: unknown, min: number, max: number, fallback: number): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

async function startServer(): Promise<void> {
  const app = express();
  app.use(express.json({ limit: '32kb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, today: getTodayUtcDate() });
  });

  app.get('/api/leaderboard', (req: Request, res: Response) => {
    const mode = req.query.mode === 'daily' ? 'daily' : 'classic';
    const today = getTodayUtcDate();
    const dateParam = typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)
      ? req.query.date
      : today;
    const playerId = sanitizeId(req.query.playerId);

    const sourceList = mode === 'daily' ? (store.daily[dateParam] ?? []) : store.classic;
    const sorted = sortRecords(sourceList);
    const playerIndex = playerId ? sorted.findIndex((entry) => entry.playerId === playerId) : -1;

    res.json({
      mode,
      date: mode === 'daily' ? dateParam : null,
      today,
      entries: sorted.slice(0, 50),
      totalPlayers: sorted.length,
      totalRuns: store.totalRuns,
      playerRank: playerIndex >= 0 ? playerIndex + 1 : null,
      playerEntry: playerIndex >= 0 ? sorted[playerIndex] : null,
    });
  });

  app.post('/api/leaderboard', (req: Request, res: Response) => {
    const body = req.body as Record<string, unknown>;
    const playerId = sanitizeId(body.playerId);
    if (!playerId) {
      res.status(400).json({ error: 'Invalid playerId' });
      return;
    }

    const mode: 'classic' | 'daily' = body.mode === 'daily' ? 'daily' : 'classic';
    const today = getTodayUtcDate();
    const dailyDate = mode === 'daily' ? today : null;
    const handle = sanitizeHandle(body.handle);
    const score = toInt(body.score, 0, 999999, 0);
    const coins = toInt(body.coins, 0, 99999, 0);
    const maxCombo = toInt(body.maxCombo, 1, 99, 1);
    const nearMisses = toInt(body.nearMisses, 0, 9999, 0);
    const skinId = typeof body.skinId === 'string' ? body.skinId.slice(0, 24) : 'pure-white';

    store.totalRuns += 1;

    const nowIso = new Date().toISOString();
    const targetList = mode === 'daily'
      ? (store.daily[today] = store.daily[today] ?? [])
      : store.classic;

    const existingIdx = targetList.findIndex((r) => r.playerId === playerId);
    let isNewRecord = false;

    if (score > 0) {
      if (existingIdx >= 0) {
        const existing = targetList[existingIdx];
        existing.handle = handle;
        existing.skinId = skinId;
        if (score > existing.score || (score === existing.score && coins > existing.coins)) {
          existing.score = score;
          existing.coins = coins;
          existing.maxCombo = maxCombo;
          existing.nearMisses = nearMisses;
          existing.updatedAt = nowIso;
          isNewRecord = true;
        }
      } else {
        targetList.push({
          id: `${mode}_${playerId}`,
          playerId,
          handle,
          score,
          coins,
          maxCombo,
          nearMisses,
          skinId,
          mode,
          dailyDate,
          updatedAt: nowIso,
        });
        isNewRecord = true;
      }
    }

    const sorted = sortRecords(targetList).slice(0, 250);
    if (mode === 'daily') {
      store.daily[today] = sorted;
      // Prune daily buckets older than 14 days to keep disk usage compact
      const keys = Object.keys(store.daily).sort();
      while (keys.length > 14) {
        const oldest = keys.shift();
        if (oldest) delete store.daily[oldest];
      }
    } else {
      store.classic = sorted;
    }

    persistStore();

    const rankIdx = sorted.findIndex((r) => r.playerId === playerId);
    res.json({
      ok: true,
      isNewRecord,
      rank: rankIdx >= 0 ? rankIdx + 1 : null,
      entries: sorted.slice(0, 50),
      totalPlayers: sorted.length,
      totalRuns: store.totalRuns,
    });
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`DON'T TOUCH RED! server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
