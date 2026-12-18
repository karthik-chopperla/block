import express, { NextFunction, Request, Response } from 'express';
import cors from 'cors';
import multer from 'multer';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { Contract, getAddress, JsonRpcProvider, isAddress, verifyMessage } from 'ethers';
import { z } from 'zod';

const PORT = Number(process.env.PORT ?? 4500);
const CHAIN_ID = BigInt(process.env.CHAIN_ID ?? '31337');
const RPC_URL = process.env.RPC_URL ?? 'http://127.0.0.1:8545';
const ROOT = __dirname;
const contractMetadataPath = path.join(ROOT, '..', 'frontend', 'src', 'assets', 'PropertyProof.json');
const contractMetadata = fs.existsSync(contractMetadataPath)
  ? JSON.parse(fs.readFileSync(contractMetadataPath, 'utf-8')) as { address?: string }
  : {};
const CONTRACT_ADDRESS = process.env.CONTRACT_ADDRESS ?? contractMetadata.address;
const ADMIN_ADDRESS = process.env.ADMIN_ADDRESS?.toLowerCase();
const UPLOADS_DIR = path.join(ROOT, 'uploads');
const DATA_DIR = path.join(ROOT, 'data');
const APPS_FILE = path.join(DATA_DIR, 'lawyer-apps.json');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(APPS_FILE)) fs.writeFileSync(APPS_FILE, '[]');

type AppStatus = 'pending' | 'approved' | 'rejected';

interface LawyerApp {
  id: string;
  fullName: string;
  email: string;
  walletAddress: string;
  barLicenseNumber: string;
  jurisdiction: string;
  reason: string;
  status: AppStatus;
  rejectReason?: string;
  submittedAt: string;
  resolvedAt?: string;
}

interface Session {
  address: string;
  expiresAt: number;
}

const challengeStore = new Map<string, { nonce: string; expiresAt: number }>();
const sessionStore = new Map<string, Session>();

function readApps(): LawyerApp[] {
  try {
    return JSON.parse(fs.readFileSync(APPS_FILE, 'utf-8')) as LawyerApp[];
  } catch {
    return [];
  }
}

let writing = Promise.resolve();
function writeApps(apps: LawyerApp[]): Promise<void> {
  writing = writing.then(
    () =>
      new Promise<void>((resolve, reject) => {
        fs.writeFile(APPS_FILE, JSON.stringify(apps, null, 2), (err) =>
          err ? reject(err) : resolve(),
        );
      }),
  );
  return writing;
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
  filename: (_req, file, cb) => {
    const random = crypto.randomBytes(12).toString('hex');
    cb(null, `${Date.now()}-${random}.pdf`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === 'application/pdf') cb(null, true);
    else cb(null, false);
  },
});

function sha256OfFile(filePath: string): string {
  const buf = fs.readFileSync(filePath);
  return '0x' + crypto.createHash('sha256').update(buf).digest('hex');
}

function normalizeAddress(address: string): string {
  if (!isAddress(address)) throw new Error('invalid wallet address');
  return getAddress(address).toLowerCase();
}

function getBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return null;
  return header.slice('Bearer '.length).trim() || null;
}

function requireSession(req: Request, res: Response, next: NextFunction): void {
  const token = getBearerToken(req);
  const session = token ? sessionStore.get(token) : undefined;
  if (!token || !session || session.expiresAt < Date.now()) {
    if (token) sessionStore.delete(token);
    res.status(401).json({ error: 'authentication required' });
    return;
  }
  (req as Request & { session: Session }).session = session;
  next();
}

async function isAdminAddress(address: string): Promise<boolean> {
  if (ADMIN_ADDRESS) return address.toLowerCase() === ADMIN_ADDRESS;
  if (!CONTRACT_ADDRESS) return false;

  const provider = new JsonRpcProvider(RPC_URL, CHAIN_ID);
  const network = await provider.getNetwork();
  if (network.chainId !== CHAIN_ID) return false;
  const contract = new Contract(CONTRACT_ADDRESS, ['function superAdmin() view returns (address)'], provider);
  return String(await contract['superAdmin']()).toLowerCase() === address.toLowerCase();
}

async function isLawyerAddress(address: string): Promise<boolean> {
  if (!CONTRACT_ADDRESS) return false;
  const provider = new JsonRpcProvider(RPC_URL, CHAIN_ID);
  const network = await provider.getNetwork();
  if (network.chainId !== CHAIN_ID) return false;
  const contract = new Contract(CONTRACT_ADDRESS, ['function isLawyer(address) view returns (bool)'], provider);
  return Boolean(await contract['isLawyer'](address));
}

async function requireAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  const session = (req as Request & { session: Session }).session;
  try {
    if (!await isAdminAddress(session.address)) {
      res.status(403).json({ error: 'administrator role required' });
      return;
    }
  } catch {
    res.status(503).json({ error: 'cannot verify administrator role' });
    return;
  }
  next();
}

const app = express();

app.disable('x-powered-by');
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'same-origin' },
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:'],
    },
  },
}));

const allowedOrigins = (process.env.CORS_ORIGINS ?? 'http://localhost:4200,http://127.0.0.1:4200')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) callback(null, true);
    else callback(new Error('origin not allowed'));
  },
  methods: ['GET', 'POST'],
  allowedHeaders: ['Authorization', 'Content-Type'],
}));
app.use(express.json({ limit: '64kb' }));

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
});
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
});
app.use('/api', apiLimiter);

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'property-proof-backend' });
});

const challengeSchema = z.object({
  address: z.string().min(1).max(42),
});

app.post('/api/auth/challenge', authLimiter, (req: Request, res: Response) => {
  const parsed = challengeSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'invalid wallet address' });

  let address: string;
  try {
    address = normalizeAddress(parsed.data.address);
  } catch {
    return res.status(400).json({ error: 'invalid wallet address' });
  }

  const nonce = crypto.randomBytes(32).toString('hex');
  challengeStore.set(address, { nonce, expiresAt: Date.now() + 5 * 60 * 1000 });
  res.json({ address, nonce, message: `PropertyProof login nonce: ${nonce}` });
});

const verifySchema = z.object({
  address: z.string().min(1).max(42),
  signature: z.string().min(1),
});

app.post('/api/auth/verify', authLimiter, (req: Request, res: Response) => {
  const parsed = verifySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'invalid authentication payload' });

  let address: string;
  try {
    address = normalizeAddress(parsed.data.address);
  } catch {
    return res.status(400).json({ error: 'invalid wallet address' });
  }

  const challenge = challengeStore.get(address);
  if (!challenge || challenge.expiresAt < Date.now()) {
    if (challenge) challengeStore.delete(address);
    return res.status(401).json({ error: 'challenge expired or missing' });
  }

  let signer: string;
  try {
    signer = verifyMessage(`PropertyProof login nonce: ${challenge.nonce}`, parsed.data.signature).toLowerCase();
  } catch {
    return res.status(401).json({ error: 'invalid signature' });
  }
  if (signer !== address) return res.status(401).json({ error: 'signature does not match address' });

  challengeStore.delete(address);
  const token = crypto.randomBytes(32).toString('base64url');
  sessionStore.set(token, { address, expiresAt: Date.now() + 60 * 60 * 1000 });
  res.json({ token, address, expiresIn: 3600 });
});

app.post('/api/files/upload', requireSession, (req: Request, res: Response, next: NextFunction) => {
  upload.single('file')(req, res, (error) => {
    if (error instanceof multer.MulterError) {
      res.status(400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? 'file exceeds 25 MB' : 'invalid upload' });
      return;
    }
    if (error) {
      res.status(400).json({ error: 'only PDF files are allowed' });
      return;
    }
    next();
  });
}, (req: Request, res: Response) => {
  if (!req.file) return res.status(400).json({ error: 'file required' });
  const filePath = path.join(UPLOADS_DIR, req.file.filename);
  const buffer = fs.readFileSync(filePath);
  if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
    fs.unlinkSync(filePath);
    return res.status(400).json({ error: 'file is not a PDF' });
  }

  const hash = sha256OfFile(filePath);
  const urlOrigin = process.env.PUBLIC_FILE_ORIGIN ?? `http://localhost:${PORT}`;
  const url = `${urlOrigin}/api/files/${req.file.filename}`;
  res.json({
    filename: req.file.filename,
    originalName: req.file.originalname,
    size: req.file.size,
    mimeType: 'application/pdf',
    hash,
    url,
  });
});

app.get('/api/files/:filename', (req: Request, res: Response) => {
  const filename = path.basename(req.params.filename);
  if (!/^\d{13,}-[a-f0-9]{24}\.pdf$/.test(filename)) {
    return res.status(404).json({ error: 'not found' });
  }
  const filePath = path.join(UPLOADS_DIR, filename);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'not found' });
  res.setHeader('Content-Disposition', 'attachment');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.sendFile(filePath);
});

const applicationSchema = z.object({
  fullName: z.string().trim().min(1).max(100),
  email: z.string().trim().email().max(254),
  walletAddress: z.string().trim().min(1).max(42),
  barLicenseNumber: z.string().trim().min(1).max(100),
  jurisdiction: z.string().trim().min(1).max(150),
  reason: z.string().trim().max(1000).default(''),
});

app.get('/api/lawyer-applications', requireSession, requireAdmin, (_req, res) => {
  res.json(readApps());
});

app.get('/api/lawyer-applications/by-wallet/:address', requireSession, async (req: Request, res: Response) => {
  let address: string;
  try {
    address = normalizeAddress(req.params.address);
  } catch {
    return res.status(400).json({ error: 'invalid wallet address' });
  }
  const session = (req as Request & { session: Session }).session;
  const admin = await isAdminAddress(session.address);
  if (!admin && session.address !== address) {
    return res.status(403).json({ error: 'wallet ownership required' });
  }
  res.json(readApps().filter((app) => app.walletAddress.toLowerCase() === address));
});

app.post('/api/lawyer-applications', requireSession, async (req: Request, res: Response) => {
  const parsed = applicationSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'invalid application payload' });

  let walletAddress: string;
  try {
    walletAddress = normalizeAddress(parsed.data.walletAddress);
  } catch {
    return res.status(400).json({ error: 'invalid wallet address' });
  }
  const session = (req as Request & { session: Session }).session;
  if (session.address !== walletAddress) {
    return res.status(403).json({ error: 'wallet does not match authenticated address' });
  }

  const apps = readApps();
  const existing = apps.find(
    (app) => app.walletAddress.toLowerCase() === walletAddress && app.status !== 'rejected',
  );
  if (existing) {
    return res.status(409).json({ error: 'an application already exists for this wallet', application: existing });
  }

  const application: LawyerApp = {
    id: crypto.randomUUID(),
    ...parsed.data,
    walletAddress,
    status: 'pending',
    submittedAt: new Date().toISOString(),
  };
  apps.push(application);
  await writeApps(apps);
  res.status(201).json(application);
});

app.post('/api/lawyer-applications/:id/mark-approved', requireSession, requireAdmin, async (req, res) => {
  const apps = readApps();
  const application = apps.find((app) => app.id === req.params.id);
  if (!application) return res.status(404).json({ error: 'not found' });
  try {
    if (!await isLawyerAddress(normalizeAddress(application.walletAddress))) {
      return res.status(409).json({ error: 'on-chain lawyer role is not granted' });
    }
  } catch {
    return res.status(503).json({ error: 'cannot verify on-chain lawyer role' });
  }
  application.status = 'approved';
  application.resolvedAt = new Date().toISOString();
  delete application.rejectReason;
  await writeApps(apps);
  res.json(application);
});

const rejectSchema = z.object({
  reason: z.string().trim().min(1).max(1000),
});

app.post('/api/lawyer-applications/:id/mark-rejected', requireSession, requireAdmin, async (req, res) => {
  const parsed = rejectSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'valid rejection reason required' });
  const apps = readApps();
  const application = apps.find((app) => app.id === req.params.id);
  if (!application) return res.status(404).json({ error: 'not found' });
  application.status = 'rejected';
  application.rejectReason = parsed.data.reason;
  application.resolvedAt = new Date().toISOString();
  await writeApps(apps);
  res.json(application);
});

app.use((_req, res) => {
  res.status(404).json({ error: 'not found' });
});

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error(error instanceof Error ? error.message : 'unknown server error');
  res.status(500).json({ error: 'internal server error' });
});

export { app };

if (require.main === module) {
  app.listen(PORT, '127.0.0.1', () => {
    console.log(`property-proof-backend listening on http://127.0.0.1:${PORT}`);
  });
}
