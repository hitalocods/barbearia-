require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const { Pool } = require('pg');
const { put } = require('@vercel/blob');

let webpushModulePromise = null;
async function getWebPush() {
  if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return null;
  if (!webpushModulePromise) {
    webpushModulePromise = import('web-push')
      .then((mod) => {
        const wp = mod?.default || mod;
        wp.setVapidDetails(
          process.env.VAPID_SUBJECT || 'mailto:admin@studiobarbearia.com',
          process.env.VAPID_PUBLIC_KEY,
          process.env.VAPID_PRIVATE_KEY
        );
        return wp;
      })
      .catch((err) => {
        webpushModulePromise = null;
        console.warn('VAPID/web-push load warning:', err.message);
        return null;
      });
  }
  return webpushModulePromise;
}

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '10mb' }));

// =========================================================================
// AUTENTICAÇÃO STATELESS (HMAC + COOKIE HTTPONLY + RATE LIMIT)
// =========================================================================
const AUTH_COOKIE_NAME = 'barbearia_admin_token';
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // 12 horas
const loginAttemptsMap = new Map();
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 8;

function getAuthSecret() {
  return process.env.AUTH_SECRET || 'studio-barbearia-hmac-secret-key-2026';
}

function getAdminPassword() {
  return process.env.ADMIN_PASSWORD || 'admin123';
}

function createSignedAdminToken() {
  const payload = Buffer.from(JSON.stringify({
    role: 'admin',
    exp: Date.now() + TOKEN_TTL_MS
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', getAuthSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySignedAdminToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return false;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return false;
  const expectedSig = crypto.createHmac('sha256', getAuthSecret()).update(payload).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data || data.role !== 'admin' || typeof data.exp !== 'number') return false;
    return data.exp > Date.now();
  } catch (_) {
    return false;
  }
}

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  header.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = decodeURIComponent(part.slice(idx + 1).trim());
      out[k] = v;
    }
  });
  return out;
}

function extractTokenFromReq(req) {
  const cookies = parseCookies(req);
  if (cookies[AUTH_COOKIE_NAME]) return cookies[AUTH_COOKIE_NAME];
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return null;
}

function requireAdminApiAuth(req, res, next) {
  const token = extractTokenFromReq(req);
  if (!verifySignedAdminToken(token)) {
    return res.status(401).json({ error: 'Não autorizado. Faça login para acessar o painel administrativo.' });
  }
  next();
}

function buildCookieHeader(token, maxAgeSec) {
  const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
  const parts = [
    `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`
  ];
  if (isProd) parts.push('Secure');
  return parts.join('; ');
}

app.get(['/login', '/login.html'], (req, res) => {
  res.sendFile(path.join(__dirname, 'login.html'));
});

app.get(['/admin', '/admin.html'], (req, res) => {
  const token = extractTokenFromReq(req);
  if (!verifySignedAdminToken(token)) {
    return res.redirect('/login');
  }
  res.sendFile(path.join(__dirname, 'admin.html'));
});

app.post('/api/auth/login', (req, res) => {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'local').toString().split(',')[0].trim();
  const now = Date.now();
  const record = loginAttemptsMap.get(ip);
  if (record && now < record.resetAt && record.count >= LOGIN_MAX_ATTEMPTS) {
    const waitMin = Math.ceil((record.resetAt - now) / 60000);
    return res.status(429).json({ error: `Muitas tentativas de login. Aguarde ${waitMin} min e tente novamente.` });
  }

  const { password } = req.body || {};
  const expectedPassword = getAdminPassword();
  const passStr = String(password || '');
  const passBuf = Buffer.from(passStr);
  const expBuf = Buffer.from(expectedPassword);
  const isMatch = passBuf.length === expBuf.length && crypto.timingSafeEqual(passBuf, expBuf);

  if (!isMatch) {
    const prev = (record && now < record.resetAt) ? record : { count: 0, resetAt: now + LOGIN_WINDOW_MS };
    prev.count += 1;
    loginAttemptsMap.set(ip, prev);
    return res.status(401).json({ error: 'Senha incorreta.' });
  }

  loginAttemptsMap.delete(ip);
  const token = createSignedAdminToken();
  res.setHeader('Set-Cookie', buildCookieHeader(token, Math.floor(TOKEN_TTL_MS / 1000)));
  res.json({ ok: true, token });
});

app.post('/api/auth/logout', (req, res) => {
  res.setHeader('Set-Cookie', buildCookieHeader('', 0));
  res.json({ ok: true });
});

app.get('/api/auth/me', (req, res) => {
  const token = extractTokenFromReq(req);
  if (!verifySignedAdminToken(token)) {
    return res.status(401).json({ authenticated: false });
  }
  res.json({ authenticated: true });
});

function createReceiptToken(appointmentId) {
  return crypto
    .createHmac('sha256', getAuthSecret())
    .update(`receipt:${String(appointmentId)}`)
    .digest('hex')
    .slice(0, 24);
}

function verifyReceiptToken(appointmentId, token) {
  if (!appointmentId || !token || typeof token !== 'string') return false;
  const expected = createReceiptToken(appointmentId);
  const tokBuf = Buffer.from(String(token));
  const expBuf = Buffer.from(expected);
  if (tokBuf.length !== expBuf.length) return false;
  return crypto.timingSafeEqual(tokBuf, expBuf);
}

app.get(['/comprovante', '/comprovante.html'], (req, res) => {
  res.sendFile(path.join(__dirname, 'comprovante.html'));
});

app.get('/b/:slug', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(path.join(__dirname), { index: 'index.html' }));

const dbConnectionString =
  process.env.DATABASE_URL ||
  process.env.POSTGRES_URL ||
  process.env.DATABASE_URL_UNPOOLED ||
  process.env.POSTGRES_URL_NON_POOLING;

const pool = new Pool({
  connectionString: dbConnectionString,
  ssl: { rejectUnauthorized: false }
});

let dbInitialized = false;
let initDbPromise = null;

async function initDB() {
  if (dbInitialized) return;
  if (initDbPromise) return initDbPromise;

  initDbPromise = (async () => {
    if (!dbConnectionString) {
      throw new Error('Variável DATABASE_URL / POSTGRES_URL não configurada no ambiente.');
    }

    // Fast-path para cold starts serverless quando o schema e constraint já estão prontos
    const readyRes = await pool.query(`
      SELECT
        to_regclass('public.units') IS NOT NULL AS has_units,
        to_regclass('public.barbers') IS NOT NULL AS has_barbers,
        to_regclass('public.services') IS NOT NULL AS has_services,
        to_regclass('public.time_slots') IS NOT NULL AS has_slots,
        to_regclass('public.appointments') IS NOT NULL AS has_appts,
        to_regclass('public.financial_entries') IS NOT NULL AS has_fin,
        to_regclass('public.barber_blocks') IS NOT NULL AS has_blocks,
        to_regclass('public.shop_settings') IS NOT NULL AS has_settings,
        to_regclass('public.push_subscriptions') IS NOT NULL AS has_push,
        EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'appointments_status_check') AS has_status_chk
    `);
    const r = readyRes.rows[0] || {};
    const schemaReady =
      r.has_units && r.has_barbers && r.has_services && r.has_slots &&
      r.has_appts && r.has_fin && r.has_blocks && r.has_settings &&
      r.has_push && r.has_status_chk;
    if (schemaReady && String(process.env.SEED_DEMO).toLowerCase() !== 'true') {
      dbInitialized = true;
      return;
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(748291045);');

    await client.query(`
      CREATE TABLE IF NOT EXISTS units (
        id SERIAL PRIMARY KEY,
        name VARCHAR(120) NOT NULL,
        neighborhood VARCHAR(80) NOT NULL,
        address TEXT NOT NULL,
        rating VARCHAR(20) DEFAULT '★ 4.9',
        status_label VARCHAR(40) DEFAULT 'Aberta agora',
        features JSONB DEFAULT '[]'::jsonb,
        image_url TEXT DEFAULT 'assets/barbers/unit-saci.jpg',
        manager_barber_id INT,
        manager_bonus_pct NUMERIC(5,2) DEFAULT 5.00,
        active BOOLEAN DEFAULT TRUE,
        sort_order INT DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS barbers (
        id SERIAL PRIMARY KEY,
        short_name VARCHAR(60) NOT NULL,
        full_name VARCHAR(120) NOT NULL,
        bg_word VARCHAR(60) NOT NULL,
        rank VARCHAR(100) DEFAULT 'Especialista em Degradê',
        rating VARCHAR(20) DEFAULT '★ 5.0',
        bio TEXT DEFAULT '',
        image_url TEXT NOT NULL,
        unit_id INT REFERENCES units(id) ON DELETE SET NULL,
        is_manager BOOLEAN DEFAULT FALSE,
        commission_pct NUMERIC(5,2) DEFAULT 50.00,
        phone VARCHAR(40) DEFAULT '',
        active BOOLEAN DEFAULT TRUE,
        sort_order INT DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS services (
        id SERIAL PRIMARY KEY,
        name VARCHAR(140) NOT NULL,
        description TEXT DEFAULT '',
        price NUMERIC(10,2) NOT NULL,
        duration_min INT DEFAULT 30,
        active BOOLEAN DEFAULT TRUE,
        sort_order INT DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS time_slots (
        id SERIAL PRIMARY KEY,
        slot_time VARCHAR(10) NOT NULL UNIQUE,
        period VARCHAR(40) DEFAULT 'Manhã',
        active BOOLEAN DEFAULT TRUE,
        sort_order INT DEFAULT 0
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS appointments (
        id SERIAL PRIMARY KEY,
        unit_id INT REFERENCES units(id) ON DELETE SET NULL,
        unit_name VARCHAR(120) NOT NULL,
        barber_id INT REFERENCES barbers(id) ON DELETE SET NULL,
        barber_name VARCHAR(120) NOT NULL,
        service_id INT REFERENCES services(id) ON DELETE SET NULL,
        service_name VARCHAR(140) NOT NULL,
        client_name VARCHAR(120) DEFAULT 'Cliente Online',
        client_phone VARCHAR(40) DEFAULT '',
        appointment_date DATE NOT NULL,
        appointment_time VARCHAR(10) NOT NULL,
        duration_min INT DEFAULT 30,
        price NUMERIC(10,2) NOT NULL,
        commission_pct NUMERIC(5,2) DEFAULT 50.00,
        commission_amount NUMERIC(10,2) DEFAULT 0.00,
        payment_method VARCHAR(40) DEFAULT 'PIX',
        status VARCHAR(30) DEFAULT 'confirmed',
        notes TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);

    // Padroniza valores legados de status antes de recriar índice e constraint
    await client.query(`
      UPDATE appointments
      SET status = CASE
        WHEN LOWER(TRIM(COALESCE(status, ''))) IN ('cancelado', 'canceled', 'cancelled') THEN 'cancelled'
        WHEN LOWER(TRIM(COALESCE(status, ''))) IN ('concluido', 'concluído', 'completed', 'finalizado') THEN 'completed'
        ELSE 'confirmed'
      END
      WHERE status IS NULL OR status NOT IN ('confirmed', 'completed', 'cancelled');
    `);

    // Remove eventuais duplicatas antigas antes de criar o índice único parcial
    await client.query(`
      DELETE FROM appointments a
      USING appointments b
      WHERE a.id > b.id
        AND a.barber_id = b.barber_id
        AND a.appointment_date = b.appointment_date
        AND a.appointment_time = b.appointment_time
        AND a.status <> 'cancelled'
        AND b.status <> 'cancelled';
    `);

    const idxRes = await client.query(`
      SELECT indexdef
      FROM pg_indexes
      WHERE tablename = 'appointments'
        AND indexname = 'idx_appointments_unique_active_slot'
    `);
    if (idxRes.rows[0] && /Cancelado/i.test(idxRes.rows[0].indexdef || '')) {
      await client.query(`DROP INDEX IF EXISTS idx_appointments_unique_active_slot;`);
    }

    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_appointments_unique_active_slot
      ON appointments (barber_id, appointment_date, appointment_time)
      WHERE status <> 'cancelled';
    `);

    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'appointments_status_check'
        ) THEN
          ALTER TABLE appointments
            ADD CONSTRAINT appointments_status_check
            CHECK (status IN ('confirmed', 'completed', 'cancelled'));
        END IF;
      END $$;
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS financial_entries (
        id SERIAL PRIMARY KEY,
        unit_id INT REFERENCES units(id) ON DELETE SET NULL,
        barber_id INT REFERENCES barbers(id) ON DELETE SET NULL,
        entry_type VARCHAR(20) NOT NULL,
        category VARCHAR(80) NOT NULL,
        description TEXT NOT NULL,
        amount NUMERIC(10,2) NOT NULL,
        payment_method VARCHAR(40) DEFAULT 'PIX',
        entry_date DATE NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);

    // BLOCO 5: Tabela de Folgas e Bloqueios de Barbeiros
    await client.query(`
      CREATE TABLE IF NOT EXISTS barber_blocks (
        id SERIAL PRIMARY KEY,
        barber_id INT NOT NULL REFERENCES barbers(id) ON DELETE CASCADE,
        block_date DATE NOT NULL,
        start_time VARCHAR(10) DEFAULT NULL,
        end_time VARCHAR(10) DEFAULT NULL,
        reason TEXT DEFAULT 'Folga / Indisponível',
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);

    // BLOCO 6: Coluna slug única em barbers
    await client.query(`
      ALTER TABLE barbers ADD COLUMN IF NOT EXISTS slug VARCHAR(80);
    `);

    // BLOCO 7: Tabela shop_settings (linha única)
    await client.query(`
      CREATE TABLE IF NOT EXISTS shop_settings (
        id INT PRIMARY KEY DEFAULT 1,
        name VARCHAR(120) NOT NULL DEFAULT 'Studio Barbearia',
        logo_url TEXT DEFAULT '',
        whatsapp VARCHAR(40) DEFAULT '(86) 99911-1001',
        instagram VARCHAR(120) DEFAULT '@studiobarbearia',
        address TEXT DEFAULT 'Unidades Saci & Promorar · Teresina, PI',
        accent_color VARCHAR(20) DEFAULT '#16794b',
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);

    await client.query(`
      INSERT INTO shop_settings (id, name, logo_url, whatsapp, instagram, address, accent_color)
      VALUES (1, 'Studio Barbearia', '', '(86) 99911-1001', '@studiobarbearia', 'Unidades Saci & Promorar · Teresina, PI', '#16794b')
      ON CONFLICT (id) DO NOTHING;
    `);

    // BLOCO 5 (WEB PUSH): Tabela de assinaturas de notificações push
    await client.query(`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id SERIAL PRIMARY KEY,
        endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        user_agent TEXT DEFAULT '',
        barber_id INT REFERENCES barbers(id) ON DELETE SET NULL,
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);

    // Seed Units if empty
    const unitsCount = await client.query('SELECT COUNT(*)::int AS cnt FROM units');
    if (unitsCount.rows[0].cnt === 0) {
      await client.query(`
        INSERT INTO units (name, neighborhood, address, rating, status_label, features, image_url, manager_bonus_pct, sort_order)
        VALUES
          ('Unidade Saci', 'Saci', 'Av. Principal do Saci · Cafeteria espresso, ambiente climatizado e estacionamento próprio.', '★ 4.9', 'Aberta agora', '["Café Espresso", "Ar-condicionado", "6 Barbeiros"]'::jsonb, '/assets/barbers/unit-saci.jpg', 5.00, 1),
          ('Unidade Promorar', 'Promorar', 'Av. Principal do Promorar · Lounge em couro e madeira, barba terapia com toalha quente e bar.', '★ 5.0', 'Aberta agora', '["Lounge VIP", "Toalha Quente", "6 Barbeiros"]'::jsonb, '/assets/barbers/unit-promorar.jpg', 5.00, 2)
      `);
    }

    // Seed Barbers if empty
    const barbersCount = await client.query('SELECT COUNT(*)::int AS cnt FROM barbers');
    if (barbersCount.rows[0].cnt === 0) {
      const unitsRes = await client.query('SELECT id, name FROM units ORDER BY id ASC');
      const uSaci = unitsRes.rows[0] ? unitsRes.rows[0].id : null;
      const uPromorar = unitsRes.rows[1] ? unitsRes.rows[1].id : uSaci;

      const insertedBarbers = await client.query(`
        INSERT INTO barbers (short_name, full_name, bg_word, rank, rating, bio, image_url, unit_id, is_manager, commission_pct, phone, sort_order)
        VALUES
          ('Matheus', 'Matheus Oliveira', 'MATHEUS', 'Especialista em Degradê', '★ 4.9', 'Especialista em degradê navalhado, cortes modernos e acabamento preciso na lâmina.', '/assets/barbers/barber-1.png', $1, TRUE, 50.00, '(86) 99911-1001', 1),
          ('Lucas', 'Lucas Santos', 'LUCAS', 'Afro & Taper Fade', '★ 5.0', 'Referência em cortes afro, taper fade americano, nudred e alinhamento de contorno.', '/assets/barbers/barber-2.png', $2, TRUE, 50.00, '(86) 99911-1002', 2),
          ('Henrique', 'Henrique Costa', 'HENRIQUE', 'Barba Terapia & Tesoura', '★ 5.0', 'Mestre em barba terapia com toalha quente, cortes clássicos na tesoura e visagismo.', '/assets/barbers/barber-3.png', $1, FALSE, 50.00, '(86) 99911-1003', 3),
          ('Kaio', 'Kaio Mendes', 'KAIO', 'Platinado & Fade', '★ 4.9', 'Especialista em platinado global, crop texturizado, mid fade e pigmentação natural.', '/assets/barbers/barber-4.png', $2, FALSE, 50.00, '(86) 99911-1004', 4),
          ('Rafael', 'Rafael Almeida', 'RAFAEL', 'Corte Social & Tesoura', '★ 4.9', 'Especialista em cabelos médios, degradê suave, modelagem de barba e cortes executivos.', '/assets/barbers/barber-5.png', $1, FALSE, 45.00, '(86) 99911-1005', 5),
          ('Gabriel', 'Gabriel Rocha', 'GABRIEL', 'Navalha & Low Fade', '★ 5.0', 'Precisão na navalha, low drop fade, sobrancelha alinhada e acabamento natural.', '/assets/barbers/barber-6.png', $2, FALSE, 45.00, '(86) 99911-1006', 6)
        RETURNING id, short_name;
      `, [uSaci, uPromorar]);

      if (uSaci && insertedBarbers.rows[0]) {
        await client.query('UPDATE units SET manager_barber_id = $1 WHERE id = $2', [insertedBarbers.rows[0].id, uSaci]);
      }
      if (uPromorar && insertedBarbers.rows[1]) {
        await client.query('UPDATE units SET manager_barber_id = $1 WHERE id = $2', [insertedBarbers.rows[1].id, uPromorar]);
      }
    }

    // Popula slug único em barbeiros que ainda não tiverem
    const barbersWithoutSlug = await client.query(`SELECT id, short_name FROM barbers WHERE slug IS NULL OR slug = '' ORDER BY id ASC`);
    for (const bRow of barbersWithoutSlug.rows) {
      const baseSlug = String(bRow.short_name || 'barbeiro')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || `barbeiro-${bRow.id}`;
      const checkSlug = await client.query(`SELECT id FROM barbers WHERE slug = $1 AND id <> $2`, [baseSlug, bRow.id]);
      const finalSlug = checkSlug.rows.length ? `${baseSlug}-${bRow.id}` : baseSlug;
      await client.query(`UPDATE barbers SET slug = $1 WHERE id = $2`, [finalSlug, bRow.id]);
    }
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_barbers_unique_slug ON barbers (slug);`);

    // Seed Services if empty
    const servicesCount = await client.query('SELECT COUNT(*)::int AS cnt FROM services');
    if (servicesCount.rows[0].cnt === 0) {
      const initialServices = [
        ['CORTE', 30, 30, 1],
        ['CORTE NAVALHADO', 35, 30, 2],
        ['BARBA', 30, 30, 3],
        ['SOBRANCELHA', 10, 15, 4],
        ['PEZINHO', 10, 15, 5],
        ['DEPILAÇÃO NASAL COM CERA', 10, 10, 6],
        ['CORTE + SOBRANCELHA', 40, 30, 7],
        ['CORTE NAVALHADO + BARBA + SOBRANCELHA', 75, 60, 8],
        ['CORTE NAVALHADO + SOBRANCELHA', 45, 40, 9],
        ['CORTE + BARBA', 60, 50, 10],
        ['CORTE NAVALHADO + BARBA', 65, 50, 11],
        ['CORTE + BARBA + SOBRANCELHA', 70, 60, 12],
        ['SELAGEM', 90, 90, 13],
        ['LUZES', 85, 60, 14],
        ['PENTEADO', 15, 30, 15],
        ['HIDRATAÇÃO', 15, 20, 16],
        ['LAVAGEM', 5, 10, 17],
        ['TINTURA', 25, 30, 18]
      ];
      for (const [name, price, duration, order] of initialServices) {
        await client.query(
          'INSERT INTO services (name, price, duration_min, sort_order) VALUES ($1, $2, $3, $4)',
          [name, price, duration, order]
        );
      }
    }

    // Seed Time Slots if empty
    const slotsCount = await client.query('SELECT COUNT(*)::int AS cnt FROM time_slots');
    if (slotsCount.rows[0].cnt === 0) {
      const slots = [
        ['08:30', 'Manhã', 1],
        ['09:00', 'Manhã', 2],
        ['09:30', 'Manhã', 3],
        ['10:00', 'Manhã', 4],
        ['10:30', 'Manhã', 5],
        ['11:00', 'Manhã', 6],
        ['11:30', 'Manhã', 7],
        ['12:00', 'Manhã', 8],
        ['15:00', 'Tarde & Noite', 9],
        ['15:30', 'Tarde & Noite', 10],
        ['16:00', 'Tarde & Noite', 11],
        ['16:30', 'Tarde & Noite', 12],
        ['17:00', 'Tarde & Noite', 13],
        ['18:30', 'Tarde & Noite', 14],
        ['19:00', 'Tarde & Noite', 15],
        ['19:30', 'Tarde & Noite', 16]
      ];
      for (const [slotTime, period, order] of slots) {
        await client.query(
          'INSERT INTO time_slots (slot_time, period, sort_order) VALUES ($1, $2, $3)',
          [slotTime, period, order]
        );
      }
    }

    // Seed demo appointments & financial entries SOMENTE se SEED_DEMO=true e tabela vazia
    if (String(process.env.SEED_DEMO).toLowerCase() === 'true') {
      const apptCount = await client.query('SELECT COUNT(*)::int AS cnt FROM appointments');
      if (apptCount.rows[0].cnt === 0) {
        const units = (await client.query('SELECT * FROM units ORDER BY id ASC')).rows;
        const barbers = (await client.query('SELECT * FROM barbers ORDER BY id ASC')).rows;
        const services = (await client.query('SELECT * FROM services ORDER BY id ASC')).rows;

        if (units.length && barbers.length && services.length) {
          const u1 = units[0];
          const u2 = units[1] || units[0];
          const b = (idx) => barbers[idx % barbers.length];
          const s = (idx) => services[idx % services.length];

          const sampleAppts = [
            { u: u1, b: b(0), s: s(1), client: 'Carlos Eduardo', phone: '(86) 99812-3344', offsetDays: 0, time: '08:30', pay: 'PIX', status: 'completed' },
            { u: u2, b: b(1), s: s(10), client: 'João Victor', phone: '(86) 98877-6655', offsetDays: 0, time: '09:00', pay: 'PIX', status: 'completed' }
          ];

          for (const item of sampleAppts) {
            const price = Number(item.s.price);
            const commPct = Number(item.b.commission_pct || 50);
            const commAmt = Number(((price * commPct) / 100).toFixed(2));
            await client.query(`
              INSERT INTO appointments
                (unit_id, unit_name, barber_id, barber_name, service_id, service_name, client_name, client_phone,
                 appointment_date, appointment_time, duration_min, price, commission_pct, commission_amount, payment_method, status)
              VALUES
                ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_DATE + ($9 || ' days')::interval, $10, $11, $12, $13, $14, $15, $16)
              ON CONFLICT DO NOTHING
            `, [
              item.u.id, item.u.name, item.b.id, item.b.full_name, item.s.id, item.s.name,
              item.client, item.phone, String(item.offsetDays), item.time, item.s.duration_min,
              price, commPct, commAmt, item.pay, item.status
            ]);
          }
        }
      }
    }

    await client.query('COMMIT');
    dbInitialized = true;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Database initialization error:', err);
    throw err;
  } finally {
    client.release();
  }
  })().catch((err) => {
    initDbPromise = null;
    throw err;
  });

  return initDbPromise;
}

// Middleware to ensure DB is initialized
app.use('/api', async (req, res, next) => {
  try {
    await initDB();
    next();
  } catch (err) {
    res.status(500).json({ error: 'Falha ao inicializar banco de dados', details: err.message });
  }
});

// Protege todas as rotas administrativas e upload
app.use('/api/admin', requireAdminApiAuth);

// =========================================================================
// UPLOAD DE IMAGEM PARA VERCEL BLOB
// =========================================================================
app.post('/api/upload', requireAdminApiAuth, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Nenhum arquivo enviado' });
    }
    const safeName = req.file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    const filename = `barbearia/${Date.now()}-${safeName}`;
    const blob = await put(filename, req.file.buffer, {
      access: 'public',
      token: process.env.BLOB_READ_WRITE_TOKEN
    });
    res.json({ url: blob.url });
  } catch (err) {
    console.error('Blob upload error:', err);
    res.status(500).json({ error: 'Erro ao enviar imagem para o Vercel Blob', details: err.message });
  }
});

// =========================================================================
// PWA MANIFESTS DINÂMICOS (BLOCO 4) + WEB PUSH HELPERS (BLOCO 5)
// =========================================================================
app.get('/manifest.webmanifest', async (req, res) => {
  let shopName = 'Agendamento Online';
  let themeColor = '#16794b';
  try {
    await initDB();
    const sRes = await pool.query('SELECT name, accent_color FROM shop_settings WHERE id = 1');
    if (sRes.rows[0]) {
      shopName = sRes.rows[0].name || shopName;
      themeColor = sRes.rows[0].accent_color || themeColor;
    }
  } catch (_) {}

  res.setHeader('Content-Type', 'application/manifest+json');
  res.json({
    name: `${shopName} — Agendamento`,
    short_name: shopName.slice(0, 15),
    description: `Agende seu horário online na ${shopName}`,
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#f3f2ee',
    theme_color: themeColor,
    icons: [
      { src: '/assets/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/assets/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/assets/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
    ]
  });
});

app.get('/admin.webmanifest', async (req, res) => {
  let shopName = 'Painel Admin';
  try {
    await initDB();
    const sRes = await pool.query('SELECT name FROM shop_settings WHERE id = 1');
    if (sRes.rows[0] && sRes.rows[0].name) {
      shopName = `ADM · ${sRes.rows[0].name}`;
    }
  } catch (_) {}

  res.setHeader('Content-Type', 'application/manifest+json');
  res.json({
    name: shopName,
    short_name: 'Painel ADM',
    description: 'Gestão de Agenda, Comissões e Financeiro',
    start_url: '/admin.html',
    scope: '/',
    display: 'standalone',
    background_color: '#141413',
    theme_color: '#141413',
    icons: [
      { src: '/assets/icons/admin-icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/assets/icons/admin-icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/assets/icons/admin-icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
    ]
  });
});

function formatDDMM(isoDate) {
  if (!isoDate) return '';
  const s = String(isoDate).slice(0, 10);
  const [, m, d] = s.split('-');
  return `${d}/${m}`;
}

async function dispatchAppointmentPushNotification(eventType, appt) {
  const webpush = await getWebPush();
  if (!webpush || !appt) {
    return { sent: 0, cleaned: 0 };
  }
  try {
    const barberFirst = String(appt.barber_name || 'Barbeiro').split(' ')[0];
    const dateDDMM = formatDDMM(appt.date_iso || appt.appointment_date);
    const labelMap = {
      new: 'Novo agendamento',
      rescheduled: 'Agendamento remarcado',
      cancelled: 'Agendamento cancelado'
    };
    const prefix = labelMap[eventType] || 'Atualização na agenda';
    const bodyText = `${prefix}: ${barberFirst} • ${appt.service_name} • ${dateDDMM} às ${appt.appointment_time} • ${appt.client_name}`;
    const targetIso = String(appt.date_iso || appt.appointment_date || '').slice(0, 10);

    // Dono (barber_id IS NULL) recebe tudo; barbeiro vinculado recebe apenas os dele
    const subsRes = await pool.query(`
      SELECT id, endpoint, p256dh, auth, barber_id
      FROM push_subscriptions
      WHERE barber_id IS NULL OR barber_id = $1
    `, [appt.barber_id || null]);

    let sent = 0;
    let cleaned = 0;

    await Promise.all(subsRes.rows.map(async (sub) => {
      const pushConfig = {
        endpoint: sub.endpoint,
        keys: { p256dh: sub.p256dh, auth: sub.auth }
      };
      const payload = JSON.stringify({
        title: prefix,
        body: bodyText,
        url: `/admin.html?date=${encodeURIComponent(targetIso)}&appt=${appt.id || ''}`,
        icon: '/assets/icons/admin-icon-192.png'
      });

      try {
        await webpush.sendNotification(pushConfig, payload, { timeout: 5000 });
        sent += 1;
        console.log(`[WebPush] Notificação enviada (${prefix}) -> sub #${sub.id}`);
      } catch (err) {
        if (err.statusCode === 410 || err.statusCode === 404) {
          await pool.query('DELETE FROM push_subscriptions WHERE id = $1', [sub.id]).catch(() => {});
          cleaned += 1;
          console.log(`[WebPush] Assinatura expirada/inválida (${err.statusCode}) removida automaticamente -> sub #${sub.id}`);
        } else {
          console.warn(`[WebPush] Falha ao enviar para sub #${sub.id}:`, err.statusCode || err.message);
        }
      }
    }));

    return { sent, cleaned };
  } catch (err) {
    console.warn('[WebPush] Erro geral no disparo:', err.message);
    return { sent: 0, cleaned: 0 };
  }
}

app.get('/api/public/vapid-public-key', (req, res) => {
  res.json({ publicKey: process.env.VAPID_PUBLIC_KEY || '' });
});

// =========================================================================
// ENDPOINTS PÚBLICOS (USADOS PELO INDEX.HTML DO CLIENTE E LOGIN)
// =========================================================================
app.get('/api/public/settings', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM shop_settings WHERE id = 1');
    res.json(result.rows[0] || {
      name: 'Studio Barbearia',
      logo_url: '',
      whatsapp: '(86) 99911-1001',
      instagram: '@studiobarbearia',
      address: 'Unidades Saci & Promorar · Teresina, PI',
      accent_color: '#16794b'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/public/bootstrap', async (req, res) => {
  try {
    const [units, barbers, services, timeSlots, settingsRes] = await Promise.all([
      pool.query(`
        SELECT u.*, b.full_name AS manager_name
        FROM units u
        LEFT JOIN barbers b ON u.manager_barber_id = b.id
        WHERE u.active = TRUE
        ORDER BY u.sort_order ASC, u.id ASC
      `),
      pool.query(`
        SELECT b.*, u.name AS unit_name
        FROM barbers b
        LEFT JOIN units u ON b.unit_id = u.id
        WHERE b.active = TRUE
        ORDER BY b.sort_order ASC, b.id ASC
      `),
      pool.query(`
        SELECT * FROM services
        WHERE active = TRUE
        ORDER BY sort_order ASC, id ASC
      `),
      pool.query(`
        SELECT * FROM time_slots
        WHERE active = TRUE
        ORDER BY sort_order ASC, slot_time ASC
      `),
      pool.query('SELECT * FROM shop_settings WHERE id = 1')
    ]);

    res.json({
      units: units.rows,
      barbers: barbers.rows,
      services: services.rows,
      timeSlots: timeSlots.rows,
      settings: settingsRes.rows[0] || null
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function normalizeAppointmentStatus(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return 'confirmed';
  const normalized = String(raw).trim().toLowerCase();
  if (['confirmed', 'agendado', 'pendente'].includes(normalized)) return 'confirmed';
  if (['completed', 'concluido', 'concluído', 'finalizado'].includes(normalized)) return 'completed';
  if (['cancelled', 'canceled', 'cancelado'].includes(normalized)) return 'cancelled';
  return null;
}

function timeStrToMinutes(timeStr) {
  if (!timeStr || typeof timeStr !== 'string') return null;
  const parts = timeStr.trim().split(':').map(Number);
  if (parts.length < 2 || Number.isNaN(parts[0]) || Number.isNaN(parts[1])) return null;
  return parts[0] * 60 + parts[1];
}

async function checkAppointmentConflict({ barber_id, appointment_date, appointment_time, duration_min = 30, exclude_id = null }) {
  if (!barber_id || !appointment_date || !appointment_time) return null;
  const newStart = timeStrToMinutes(appointment_time);
  if (newStart === null) return null;
  const newEnd = newStart + Math.max(15, Number(duration_min || 30));

  // 0. Verifica se o serviço ultrapassa o fim do expediente ativo (último slot + 30min)
  const slotsRes = await pool.query('SELECT slot_time FROM time_slots WHERE active = TRUE ORDER BY sort_order ASC, slot_time ASC');
  const activeSlotMins = slotsRes.rows.map((r) => timeStrToMinutes(r.slot_time)).filter((m) => m !== null);
  if (activeSlotMins.length > 0) {
    const maxSlotStart = Math.max(...activeSlotMins);
    const closingMin = maxSlotStart + 30;
    if (newEnd > closingMin) {
      return {
        is_overtime: true,
        client_name: 'Fim do expediente',
        appointment_time: appointment_time
      };
    }
  }

  // 1. Verifica bloqueios / folgas do barbeiro nesta data
  const blocksRes = await pool.query(`
    SELECT id, start_time, end_time, reason
    FROM barber_blocks
    WHERE barber_id = $1 AND block_date = $2
  `, [barber_id, appointment_date]);

  for (const blk of blocksRes.rows) {
    if (!blk.start_time || !blk.end_time) {
      return { is_block: true, client_name: blk.reason || 'Folga (Dia inteiro)', appointment_time: 'Dia inteiro' };
    }
    const bStart = timeStrToMinutes(blk.start_time);
    const bEnd = timeStrToMinutes(blk.end_time);
    if (bStart !== null && bEnd !== null && newStart < bEnd && newEnd > bStart) {
      return { is_block: true, client_name: blk.reason || 'Horário bloqueado', appointment_time: `${blk.start_time}-${blk.end_time}` };
    }
  }

  // 2. Verifica agendamentos ativos do barbeiro nesta data
  const params = [barber_id, appointment_date];
  let sql = `
    SELECT id, client_name, appointment_time, duration_min
    FROM appointments
    WHERE barber_id = $1
      AND appointment_date = $2
      AND status <> 'cancelled'
  `;
  if (exclude_id) {
    params.push(exclude_id);
    sql += ` AND id <> $3`;
  }

  const existing = await pool.query(sql, params);
  for (const row of existing.rows) {
    const exStart = timeStrToMinutes(row.appointment_time);
    if (exStart === null) continue;
    const exEnd = exStart + Math.max(15, Number(row.duration_min || 30));
    if (newStart < exEnd && newEnd > exStart) {
      return row;
    }
  }
  return null;
}

app.get('/api/public/occupied-slots', async (req, res) => {
  try {
    const { date, barber_id, month_start, month_end } = req.query;

    // Retorno de dias inteiros bloqueados no mês para o calendário do cliente
    if (barber_id && month_start && month_end && !date) {
      const fullBlocksRes = await pool.query(`
        SELECT TO_CHAR(block_date, 'YYYY-MM-DD') AS date_iso
        FROM barber_blocks
        WHERE barber_id = $1
          AND block_date >= $2
          AND block_date <= $3
          AND (start_time IS NULL OR start_time = '' OR end_time IS NULL OR end_time = '')
      `, [barber_id, month_start, month_end]);
      return res.json({
        occupied: [],
        fullDayBlocked: false,
        blockedDates: fullBlocksRes.rows.map((r) => r.date_iso)
      });
    }

    if (!date) return res.json({ occupied: [], fullDayBlocked: false, blockedDates: [] });

    const allSlotsRes = await pool.query('SELECT slot_time FROM time_slots WHERE active = TRUE ORDER BY sort_order ASC, slot_time ASC');
    const allSlots = allSlotsRes.rows.map((r) => r.slot_time);

    const occupiedSet = new Set();
    let fullDayBlocked = false;

    if (barber_id) {
      const blocksRes = await pool.query(`
        SELECT start_time, end_time
        FROM barber_blocks
        WHERE barber_id = $1 AND block_date = $2
      `, [barber_id, date]);

      for (const blk of blocksRes.rows) {
        if (!blk.start_time || !blk.end_time) {
          fullDayBlocked = true;
          allSlots.forEach((s) => occupiedSet.add(s));
        } else {
          const bStart = timeStrToMinutes(blk.start_time);
          const bEnd = timeStrToMinutes(blk.end_time);
          if (bStart !== null && bEnd !== null) {
            for (const slot of allSlots) {
              const sMin = timeStrToMinutes(slot);
              if (sMin !== null && sMin >= bStart && sMin < bEnd) {
                occupiedSet.add(slot);
              }
            }
          }
        }
      }
    }

    const params = [date];
    let query = `
      SELECT appointment_time, duration_min
      FROM appointments
      WHERE appointment_date = $1
        AND status <> 'cancelled'
    `;
    if (barber_id) {
      params.push(barber_id);
      query += ` AND barber_id = $2`;
    }
    const result = await pool.query(query, params);

    for (const appt of result.rows) {
      occupiedSet.add(appt.appointment_time);
      const startMin = timeStrToMinutes(appt.appointment_time);
      const dur = Math.max(15, Number(appt.duration_min || 30));
      if (startMin !== null && dur > 30) {
        const endMin = startMin + dur;
        for (const slot of allSlots) {
          const sMin = timeStrToMinutes(slot);
          if (sMin !== null && sMin >= startMin && sMin < endMin) {
            occupiedSet.add(slot);
          }
        }
      }
    }

    res.json({ occupied: Array.from(occupiedSet), fullDayBlocked });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/public/appointments', async (req, res) => {
  try {
    const {
      unit_id, unit_name, barber_id, barber_name,
      service_id, service_name, client_name, client_phone,
      appointment_date, appointment_time, payment_method, notes
    } = req.body;

    if (!barber_id || !appointment_date || !appointment_time) {
      return res.status(400).json({ error: 'Barbeiro, data e horário são obrigatórios.' });
    }

    // Fetch service and barber for accurate price & commission calculation
    let price = Number(req.body.price || 30);
    let duration_min = 30;
    if (service_id) {
      const sRes = await pool.query('SELECT price, duration_min, name FROM services WHERE id = $1', [service_id]);
      if (sRes.rows[0]) {
        price = Number(sRes.rows[0].price);
        duration_min = Number(sRes.rows[0].duration_min);
      }
    }

    const conflict = await checkAppointmentConflict({
      barber_id,
      appointment_date,
      appointment_time,
      duration_min
    });
    if (conflict) {
      const msg = conflict.is_overtime
        ? `Este serviço dura ${duration_min} min e ultrapassa o horário de fechamento do expediente.`
        : 'Este horário acabou de ser ocupado. Por favor, escolha outro horário.';
      return res.status(409).json({
        error: msg,
        conflict_time: conflict.appointment_time
      });
    }

    let commission_pct = 50;
    if (barber_id) {
      const bRes = await pool.query('SELECT commission_pct FROM barbers WHERE id = $1', [barber_id]);
      if (bRes.rows[0]) {
        commission_pct = Number(bRes.rows[0].commission_pct);
      }
    }

    const commission_amount = Number(((price * commission_pct) / 100).toFixed(2));

    const inserted = await pool.query(`
      INSERT INTO appointments
        (unit_id, unit_name, barber_id, barber_name, service_id, service_name,
         client_name, client_phone, appointment_date, appointment_time,
         duration_min, price, commission_pct, commission_amount, payment_method, status, notes)
      VALUES
        ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 'confirmed', $16)
      RETURNING *, TO_CHAR(appointment_date, 'YYYY-MM-DD') AS date_iso
    `, [
      unit_id || null, unit_name || 'Unidade Saci',
      barber_id || null, barber_name || 'Barbeiro',
      service_id || null, service_name || 'CORTE',
      client_name || 'Cliente Online', client_phone || '',
      appointment_date, appointment_time,
      duration_min, price, commission_pct, commission_amount,
      payment_method || 'PIX', notes || ''
    ]);

    const newAppt = inserted.rows[0];
    await dispatchAppointmentPushNotification('new', newAppt).catch(() => {});

    const receipt_token = createReceiptToken(newAppt.id);
    const receipt_url = `/comprovante?id=${newAppt.id}&t=${receipt_token}`;

    res.json({ appointment: newAppt, receipt_token, receipt_url });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Este horário acabou de ser ocupado. Por favor, escolha outro horário.' });
    }
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/public/receipt/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const token = req.query.t;
    if (!Number.isInteger(id) || id <= 0 || !verifyReceiptToken(id, token)) {
      return res.status(403).json({ error: 'Link de comprovante inválido ou não autorizado.' });
    }

    const [apptRes, settingsRes] = await Promise.all([
      pool.query(`
        SELECT a.id, a.unit_id, a.unit_name, a.barber_id, a.barber_name,
               a.service_id, a.service_name, a.client_name,
               TO_CHAR(a.appointment_date, 'YYYY-MM-DD') AS date_iso,
               a.appointment_time, a.duration_min, a.price, a.payment_method, a.status,
               u.address AS unit_address,
               b.image_url AS barber_image,
               b.phone AS barber_phone
        FROM appointments a
        LEFT JOIN units u ON a.unit_id = u.id
        LEFT JOIN barbers b ON a.barber_id = b.id
        WHERE a.id = $1
      `, [id]),
      pool.query('SELECT name, logo_url, whatsapp, instagram, address, accent_color FROM shop_settings WHERE id = 1')
    ]);

    if (!apptRes.rows[0]) {
      return res.status(404).json({ error: 'Agendamento não encontrado.' });
    }

    res.json({
      appointment: apptRes.rows[0],
      settings: settingsRes.rows[0] || null
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// =========================================================================
// CRUD ADMINISTRATIVO COMPLETO (UNIDADES, BARBEIROS, SERVIÇOS, HORÁRIOS)
// =========================================================================

// --- UNIDADES ---
app.get('/api/admin/units', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT u.*, b.full_name AS manager_name, b.short_name AS manager_short_name
      FROM units u
      LEFT JOIN barbers b ON u.manager_barber_id = b.id
      ORDER BY u.sort_order ASC, u.id ASC
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/units', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { name, neighborhood, address, rating, status_label, features, image_url, manager_barber_id, manager_bonus_pct, active } = req.body;
    const featuresJson = Array.isArray(features) ? JSON.stringify(features) : JSON.stringify(String(features || '').split(',').map(s => s.trim()).filter(Boolean));
    const result = await client.query(`
      INSERT INTO units (name, neighborhood, address, rating, status_label, features, image_url, manager_barber_id, manager_bonus_pct, active)
      VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10)
      RETURNING *
    `, [
      name, neighborhood, address, rating || '★ 4.9', status_label || 'Aberta agora',
      featuresJson, image_url || 'assets/barbers/unit-saci.jpg',
      manager_barber_id || null, Number(manager_bonus_pct ?? 5), active !== false
    ]);

    if (manager_barber_id) {
      await client.query('UPDATE barbers SET is_manager = TRUE, unit_id = $1 WHERE id = $2', [result.rows[0].id, manager_barber_id]);
    }
    await client.query('COMMIT');
    res.json(result.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

app.put('/api/admin/units/:id', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { id } = req.params;
    const { name, neighborhood, address, rating, status_label, features, image_url, manager_barber_id, manager_bonus_pct, active } = req.body;
    const featuresJson = Array.isArray(features) ? JSON.stringify(features) : JSON.stringify(String(features || '').split(',').map(s => s.trim()).filter(Boolean));

    const result = await client.query(`
      UPDATE units
      SET name = $1, neighborhood = $2, address = $3, rating = $4, status_label = $5,
          features = $6::jsonb, image_url = $7, manager_barber_id = $8, manager_bonus_pct = $9, active = $10
      WHERE id = $11
      RETURNING *
    `, [
      name, neighborhood, address, rating || '★ 4.9', status_label || 'Aberta agora',
      featuresJson, image_url, manager_barber_id || null, Number(manager_bonus_pct ?? 5), active !== false, id
    ]);

    if (manager_barber_id) {
      await client.query('UPDATE barbers SET is_manager = TRUE, unit_id = $1 WHERE id = $2', [id, manager_barber_id]);
    }
    await client.query('COMMIT');
    res.json(result.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

app.delete('/api/admin/units/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM units WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- BARBEIROS ---
app.get('/api/admin/barbers', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT b.*, u.name AS unit_name
      FROM barbers b
      LEFT JOIN units u ON b.unit_id = u.id
      ORDER BY b.sort_order ASC, b.id ASC
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function sanitizeSlug(raw, fallback = 'barbeiro') {
  return String(raw || fallback)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || fallback;
}

app.post('/api/admin/barbers', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { short_name, full_name, slug, bg_word, rank, rating, bio, image_url, unit_id, is_manager, commission_pct, phone, active } = req.body;
    const computedShort = short_name || full_name.split(' ')[0];
    const computedBg = (bg_word || computedShort).toUpperCase();
    let finalSlug = sanitizeSlug(slug || computedShort);
    const dupCheck = await client.query('SELECT id FROM barbers WHERE slug = $1', [finalSlug]);
    if (dupCheck.rows.length) {
      finalSlug = `${finalSlug}-${Date.now().toString().slice(-4)}`;
    }

    const result = await client.query(`
      INSERT INTO barbers
        (short_name, full_name, slug, bg_word, rank, rating, bio, image_url, unit_id, is_manager, commission_pct, phone, active)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      RETURNING *
    `, [
      computedShort, full_name, finalSlug, computedBg, rank || 'Barbeiro Especialista', rating || '★ 5.0',
      bio || '', image_url || '/assets/barbers/barber-1.png', unit_id || null,
      false, Number(commission_pct ?? 50), phone || '', active !== false
    ]);

    await client.query('COMMIT');
    res.json(result.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

app.put('/api/admin/barbers/:id', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { id } = req.params;
    const { short_name, full_name, slug, bg_word, rank, rating, bio, image_url, unit_id, commission_pct, phone, active } = req.body;
    const computedShort = short_name || full_name.split(' ')[0];
    const computedBg = (bg_word || computedShort).toUpperCase();
    const newCommPct = Number(commission_pct ?? 50);
    let finalSlug = sanitizeSlug(slug || computedShort);
    const dupCheck = await client.query('SELECT id FROM barbers WHERE slug = $1 AND id <> $2', [finalSlug, id]);
    if (dupCheck.rows.length) {
      finalSlug = `${finalSlug}-${id}`;
    }

    const result = await client.query(`
      UPDATE barbers
      SET short_name = $1, full_name = $2, slug = $3, bg_word = $4, rank = $5, rating = $6,
          bio = $7, image_url = $8, unit_id = $9, is_manager = $10,
          commission_pct = $11, phone = $12, active = $13
      WHERE id = $14
      RETURNING *
    `, [
      computedShort, full_name, finalSlug, computedBg, rank, rating || '★ 5.0',
      bio || '', image_url, unit_id || null, false,
      newCommPct, phone || '', active !== false, id
    ]);

    // Recalcula comissão nos agendamentos do barbeiro ao alterar % de comissão
    await client.query(`
      UPDATE appointments
      SET commission_pct = $1,
          commission_amount = ROUND((price * $1) / 100.0, 2)
      WHERE barber_id = $2
    `, [newCommPct, id]);

    await client.query('COMMIT');
    res.json(result.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

app.delete('/api/admin/barbers/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM barbers WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- SERVIÇOS ---
app.get('/api/admin/services', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM services ORDER BY sort_order ASC, id ASC');
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/services', async (req, res) => {
  try {
    const { name, description, price, duration_min, active } = req.body;
    const result = await pool.query(`
      INSERT INTO services (name, description, price, duration_min, active)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING *
    `, [name, description || '', Number(price), Number(duration_min || 30), active !== false]);
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/admin/services/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, description, price, duration_min, active } = req.body;
    const result = await pool.query(`
      UPDATE services
      SET name = $1, description = $2, price = $3, duration_min = $4, active = $5
      WHERE id = $6
      RETURNING *
    `, [name, description || '', Number(price), Number(duration_min || 30), active !== false, id]);
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/services/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM services WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- HORÁRIOS (TIME SLOTS) ---
app.get('/api/admin/time-slots', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM time_slots ORDER BY sort_order ASC, slot_time ASC');
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/time-slots', async (req, res) => {
  try {
    const { slot_time, period, active } = req.body;
    const result = await pool.query(`
      INSERT INTO time_slots (slot_time, period, active)
      VALUES ($1, $2, $3)
      ON CONFLICT (slot_time) DO UPDATE SET period = EXCLUDED.period, active = EXCLUDED.active
      RETURNING *
    `, [slot_time, period || 'Manhã', active !== false]);
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/admin/time-slots/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { slot_time, period, active } = req.body;
    const result = await pool.query(`
      UPDATE time_slots SET slot_time = $1, period = $2, active = $3 WHERE id = $4 RETURNING *
    `, [slot_time, period || 'Manhã', active !== false, id]);
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/time-slots/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM time_slots WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- BLOQUEIOS E FOLGAS DE BARBEIROS (BLOCO 5) ---
app.get('/api/admin/barber-blocks', async (req, res) => {
  try {
    const { barber_id } = req.query;
    const params = [];
    let whereSql = '';
    if (barber_id && barber_id !== 'all') {
      params.push(barber_id);
      whereSql = 'WHERE bb.barber_id = $1';
    }
    const result = await pool.query(`
      SELECT bb.*, TO_CHAR(bb.block_date, 'YYYY-MM-DD') AS date_iso,
             b.full_name AS barber_name, b.short_name AS barber_short_name
      FROM barber_blocks bb
      JOIN barbers b ON bb.barber_id = b.id
      ${whereSql}
      ORDER BY bb.block_date DESC, bb.start_time ASC NULLS FIRST, bb.id DESC
    `, params);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/barber-blocks', async (req, res) => {
  try {
    const { barber_id, block_date, start_time, end_time, reason } = req.body;
    if (!barber_id || !block_date) {
      return res.status(400).json({ error: 'Barbeiro e data do bloqueio são obrigatórios.' });
    }
    const result = await pool.query(`
      INSERT INTO barber_blocks (barber_id, block_date, start_time, end_time, reason)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING *, TO_CHAR(block_date, 'YYYY-MM-DD') AS date_iso
    `, [
      Number(barber_id),
      block_date,
      start_time ? start_time.trim() : null,
      end_time ? end_time.trim() : null,
      reason || 'Folga / Indisponível'
    ]);
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/barber-blocks/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM barber_blocks WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- CONFIGURAÇÕES DA BARBEARIA (BLOCO 7) ---
app.get('/api/admin/settings', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM shop_settings WHERE id = 1');
    res.json(result.rows[0] || {});
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/admin/settings', async (req, res) => {
  try {
    const { name, logo_url, whatsapp, instagram, address, accent_color } = req.body;
    const result = await pool.query(`
      INSERT INTO shop_settings (id, name, logo_url, whatsapp, instagram, address, accent_color, updated_at)
      VALUES (1, $1, $2, $3, $4, $5, $6, NOW())
      ON CONFLICT (id) DO UPDATE SET
        name = EXCLUDED.name,
        logo_url = EXCLUDED.logo_url,
        whatsapp = EXCLUDED.whatsapp,
        instagram = EXCLUDED.instagram,
        address = EXCLUDED.address,
        accent_color = EXCLUDED.accent_color,
        updated_at = NOW()
      RETURNING *
    `, [
      name || 'Barbearia',
      logo_url || '',
      whatsapp || '',
      instagram || '',
      address || '',
      accent_color || '#16794b'
    ]);
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// =========================================================================
// AGENDAMENTOS (AGENDA CALENDÁRIO + CRUD DE ATENDIMENTOS)
// =========================================================================
app.get('/api/admin/appointments', async (req, res) => {
  try {
    const { start_date, end_date, unit_id, barber_id, status } = req.query;
    const params = [];
    const where = [];

    if (start_date) {
      params.push(start_date);
      where.push(`a.appointment_date >= $${params.length}`);
    }
    if (end_date) {
      params.push(end_date);
      where.push(`a.appointment_date <= $${params.length}`);
    }
    if (unit_id && unit_id !== 'all') {
      params.push(unit_id);
      where.push(`a.unit_id = $${params.length}`);
    }
    if (barber_id && barber_id !== 'all') {
      params.push(barber_id);
      where.push(`a.barber_id = $${params.length}`);
    }
    if (status && status !== 'all') {
      params.push(status);
      where.push(`a.status = $${params.length}`);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const result = await pool.query(`
      SELECT a.*, TO_CHAR(a.appointment_date, 'YYYY-MM-DD') AS date_iso
      FROM appointments a
      ${whereSql}
      ORDER BY a.appointment_date ASC, a.appointment_time ASC
    `, params);

    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/appointments', async (req, res) => {
  try {
    const {
      unit_id, unit_name, barber_id, barber_name,
      service_id, service_name, client_name, client_phone,
      appointment_date, appointment_time, duration_min,
      price, commission_pct, payment_method, status, notes
    } = req.body;

    const normalizedStatus = normalizeAppointmentStatus(status);
    if (!normalizedStatus) {
      return res.status(400).json({ error: 'Status inválido. Valores aceitos: confirmed, completed ou cancelled.' });
    }

    let dur = Number(duration_min || 30);
    if (!duration_min && service_id) {
      const sRes = await pool.query('SELECT duration_min FROM services WHERE id = $1', [service_id]);
      if (sRes.rows[0]) dur = Number(sRes.rows[0].duration_min || 30);
    }

    if (normalizedStatus !== 'cancelled') {
      const conflict = await checkAppointmentConflict({
        barber_id,
        appointment_date,
        appointment_time,
        duration_min: dur
      });
      if (conflict) {
        return res.status(409).json({
          error: `Conflito de horário: este barbeiro já possui agendamento às ${conflict.appointment_time} (${conflict.client_name}).`
        });
      }
    }

    const p = Number(price || 0);
    const cPct = Number(commission_pct ?? 50);
    const cAmt = Number(((p * cPct) / 100).toFixed(2));

    const result = await pool.query(`
      INSERT INTO appointments
        (unit_id, unit_name, barber_id, barber_name, service_id, service_name,
         client_name, client_phone, appointment_date, appointment_time,
         duration_min, price, commission_pct, commission_amount, payment_method, status, notes)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
      RETURNING *, TO_CHAR(appointment_date, 'YYYY-MM-DD') AS date_iso
    `, [
      unit_id || null, unit_name || 'Unidade Saci',
      barber_id || null, barber_name || 'Barbeiro',
      service_id || null, service_name || 'CORTE',
      client_name || 'Cliente', client_phone || '',
      appointment_date, appointment_time,
      dur, p, cPct, cAmt,
      payment_method || 'PIX', normalizedStatus, notes || ''
    ]);
    res.json(result.rows[0]);
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Conflito de horário: o barbeiro já possui agendamento ativo neste horário.' });
    }
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/admin/appointments/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const {
      unit_id, unit_name, barber_id, barber_name,
      service_id, service_name, client_name, client_phone,
      appointment_date, appointment_time, duration_min,
      price, commission_pct, payment_method, status, notes
    } = req.body;

    const normalizedStatus = normalizeAppointmentStatus(status);
    if (!normalizedStatus) {
      return res.status(400).json({ error: 'Status inválido. Valores aceitos: confirmed, completed ou cancelled.' });
    }

    let dur = Number(duration_min || 30);
    if (!duration_min && service_id) {
      const sRes = await pool.query('SELECT duration_min FROM services WHERE id = $1', [service_id]);
      if (sRes.rows[0]) dur = Number(sRes.rows[0].duration_min || 30);
    }

    if (normalizedStatus !== 'cancelled') {
      const conflict = await checkAppointmentConflict({
        barber_id,
        appointment_date,
        appointment_time,
        duration_min: dur,
        exclude_id: id
      });
      if (conflict) {
        return res.status(409).json({
          error: `Conflito de horário: este barbeiro já possui agendamento às ${conflict.appointment_time} (${conflict.client_name}).`
        });
      }
    }

    const p = Number(price || 0);
    const cPct = Number(commission_pct ?? 50);
    const cAmt = Number(((p * cPct) / 100).toFixed(2));

    const prevRes = await pool.query(`SELECT *, TO_CHAR(appointment_date, 'YYYY-MM-DD') AS date_iso FROM appointments WHERE id = $1`, [id]);
    const prevAppt = prevRes.rows[0];

    const result = await pool.query(`
      UPDATE appointments
      SET unit_id = $1, unit_name = $2, barber_id = $3, barber_name = $4,
          service_id = $5, service_name = $6, client_name = $7, client_phone = $8,
          appointment_date = $9, appointment_time = $10, duration_min = $11,
          price = $12, commission_pct = $13, commission_amount = $14,
          payment_method = $15, status = $16, notes = $17
      WHERE id = $18
      RETURNING *, TO_CHAR(appointment_date, 'YYYY-MM-DD') AS date_iso
    `, [
      unit_id || null, unit_name, barber_id || null, barber_name,
      service_id || null, service_name, client_name, client_phone || '',
      appointment_date, appointment_time, dur,
      p, cPct, cAmt, payment_method || 'PIX', normalizedStatus, notes || '', id
    ]);
    const updatedAppt = result.rows[0];

    if (prevAppt && updatedAppt) {
      if (prevAppt.status !== 'cancelled' && updatedAppt.status === 'cancelled') {
        await dispatchAppointmentPushNotification('cancelled', updatedAppt).catch(() => {});
      } else if (
        prevAppt.date_iso !== updatedAppt.date_iso ||
        prevAppt.appointment_time !== updatedAppt.appointment_time ||
        Number(prevAppt.barber_id) !== Number(updatedAppt.barber_id)
      ) {
        await dispatchAppointmentPushNotification('rescheduled', updatedAppt).catch(() => {});
      }
    }

    res.json(updatedAppt);
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Conflito de horário: o barbeiro já possui agendamento ativo neste horário.' });
    }
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/appointments/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM appointments WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// =========================================================================
// ROTAS PROTEGIDAS DE ASSINATURA WEB PUSH (BLOCO 5)
// =========================================================================
app.post('/api/admin/push/subscribe', async (req, res) => {
  try {
    const { subscription, barber_id } = req.body || {};
    if (!subscription || !subscription.endpoint || !subscription.keys?.p256dh || !subscription.keys?.auth) {
      return res.status(400).json({ error: 'Dados de assinatura push inválidos.' });
    }
    const ua = String(req.headers['user-agent'] || '').slice(0, 250);
    const bId = barber_id && barber_id !== 'all' && barber_id !== 'owner' ? Number(barber_id) : null;

    const result = await pool.query(`
      INSERT INTO push_subscriptions (endpoint, p256dh, auth, user_agent, barber_id)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (endpoint) DO UPDATE SET
        p256dh = EXCLUDED.p256dh,
        auth = EXCLUDED.auth,
        user_agent = EXCLUDED.user_agent,
        barber_id = EXCLUDED.barber_id
      RETURNING *
    `, [subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth, ua, bId]);

    res.json({ ok: true, subscription: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/push/unsubscribe', async (req, res) => {
  try {
    const { endpoint } = req.body || {};
    if (!endpoint) {
      return res.status(400).json({ error: 'Endpoint é obrigatório para cancelar assinatura.' });
    }
    await pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// =========================================================================
// LANÇAMENTOS FINANCEIROS EXTRAS (RECEITAS AVULSAS E DESPESAS)
// =========================================================================
app.get('/api/admin/financial-entries', async (req, res) => {
  try {
    const { start_date, end_date, unit_id, barber_id } = req.query;
    const params = [];
    const where = [];
    if (start_date) {
      params.push(start_date);
      where.push(`f.entry_date >= $${params.length}::date`);
    }
    if (end_date) {
      params.push(end_date);
      where.push(`f.entry_date <= $${params.length}::date`);
    }
    if (unit_id && unit_id !== 'all') {
      params.push(unit_id);
      where.push(`f.unit_id = $${params.length}`);
    }
    if (barber_id && barber_id !== 'all') {
      params.push(barber_id);
      where.push(`f.barber_id = $${params.length}`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const result = await pool.query(`
      SELECT f.*, TO_CHAR(f.entry_date, 'YYYY-MM-DD') AS date_iso,
             u.name AS unit_name, b.full_name AS barber_name
      FROM financial_entries f
      LEFT JOIN units u ON f.unit_id = u.id
      LEFT JOIN barbers b ON f.barber_id = b.id
      ${whereSql}
      ORDER BY f.entry_date DESC, f.id DESC
    `, params);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/financial-entries', async (req, res) => {
  try {
    const { unit_id, barber_id, entry_type, category, description, amount, payment_method, entry_date } = req.body;
    const result = await pool.query(`
      INSERT INTO financial_entries (unit_id, barber_id, entry_type, category, description, amount, payment_method, entry_date)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING *, TO_CHAR(entry_date, 'YYYY-MM-DD') AS date_iso
    `, [
      unit_id || null, barber_id || null, entry_type || 'expense',
      category || 'Outros', description, Number(amount),
      payment_method || 'PIX', entry_date
    ]);
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/admin/financial-entries/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { unit_id, barber_id, entry_type, category, description, amount, payment_method, entry_date } = req.body;
    const result = await pool.query(`
      UPDATE financial_entries
      SET unit_id = $1, barber_id = $2, entry_type = $3, category = $4,
          description = $5, amount = $6, payment_method = $7, entry_date = $8
      WHERE id = $9
      RETURNING *, TO_CHAR(entry_date, 'YYYY-MM-DD') AS date_iso
    `, [
      unit_id || null, barber_id || null, entry_type || 'expense',
      category || 'Outros', description, Number(amount),
      payment_method || 'PIX', entry_date, id
    ]);
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/financial-entries/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM financial_entries WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Funções utilitárias de precisão financeira em centavos (evita erros de ponto flutuante IEEE 754)
function toCents(val) {
  return Math.round(Number(val || 0) * 100);
}

function fromCents(cents) {
  return Number((Math.round(cents) / 100).toFixed(2));
}

function calcCommissionCents(priceCents, pct) {
  return Math.round((priceCents * Number(pct || 0)) / 100);
}

// =========================================================================
// RELATÓRIO COMPLETO & FINANCEIRO (POR DIA, SEMANA, MÊS, ANO + COMISSÕES + GERENTES)
// REGRA FINANCEIRA:
// 1. A lista `appointments` retorna os agendamentos do período (confirmed, completed, cancelled) para a tabela da Agenda.
// 2. O Faturamento Bruto de Serviços, Comissões de Barbeiros e Bônus de Gerentes contabilizam SOMENTE status === 'completed' (Concluído).
// 3. A comissão de cada agendamento usa o `commission_pct` gravado no ato do agendamento (snapshot histórico), garantindo que alterações futuras na taxa do barbeiro não alterem retroativamente fechamentos passados.
// =========================================================================
app.get('/api/admin/reports', async (req, res) => {
  try {
    const { start_date, end_date, unit_id, barber_id, service_id } = req.query;
    const params = [];
    const apptWhere = ['1=1'];
    const finWhere = [];

    if (start_date) {
      params.push(start_date);
      apptWhere.push(`a.appointment_date >= $${params.length}::date`);
      finWhere.push(`f.entry_date >= $${params.length}::date`);
    }
    if (end_date) {
      params.push(end_date);
      apptWhere.push(`a.appointment_date <= $${params.length}::date`);
      finWhere.push(`f.entry_date <= $${params.length}::date`);
    }
    if (unit_id && unit_id !== 'all') {
      params.push(unit_id);
      apptWhere.push(`a.unit_id = $${params.length}`);
      finWhere.push(`f.unit_id = $${params.length}`);
    }

    const finParams = [...params];
    const skipFinancialEntries = Boolean(service_id && service_id !== 'all');
    if (barber_id && barber_id !== 'all') {
      params.push(barber_id);
      apptWhere.push(`a.barber_id = $${params.length}`);
      finParams.push(barber_id);
      finWhere.push(`f.barber_id = $${finParams.length}`);
    }
    if (service_id && service_id !== 'all') {
      params.push(service_id);
      apptWhere.push(`a.service_id = $${params.length}`);
    }

    const appointmentsRes = await pool.query(`
      SELECT a.*, TO_CHAR(a.appointment_date, 'YYYY-MM-DD') AS date_iso
      FROM appointments a
      WHERE ${apptWhere.join(' AND ')}
      ORDER BY a.appointment_date DESC, a.appointment_time DESC
    `, params);

    const finWhereSql = finWhere.length ? `WHERE ${finWhere.join(' AND ')}` : '';
    const finRes = skipFinancialEntries
      ? { rows: [] }
      : await pool.query(`
          SELECT f.*, TO_CHAR(f.entry_date, 'YYYY-MM-DD') AS date_iso,
                 u.name AS unit_name, b.full_name AS barber_name
          FROM financial_entries f
          LEFT JOIN units u ON f.unit_id = u.id
          LEFT JOIN barbers b ON f.barber_id = b.id
          ${finWhereSql}
          ORDER BY f.entry_date DESC, f.id DESC
        `, finParams);

    const unitsRes = await pool.query(`
      SELECT u.*, b.full_name AS manager_name
      FROM units u
      LEFT JOIN barbers b ON u.manager_barber_id = b.id
      ORDER BY u.id ASC
    `);
    const barbersRes = await pool.query(`
      SELECT b.*, u.name AS unit_name
      FROM barbers b
      LEFT JOIN units u ON b.unit_id = u.id
      ORDER BY b.id ASC
    `);

    const appointments = appointmentsRes.rows;
    const completedAppointments = appointments.filter((a) => a.status === 'completed');
    const financialEntries = finRes.rows;
    const units = unit_id && unit_id !== 'all'
      ? unitsRes.rows.filter((u) => Number(u.id) === Number(unit_id))
      : unitsRes.rows;
    const barbers = barbersRes.rows;

    // Estatísticas por Unidade em centavos (apenas atendimentos concluídos entram no financeiro)
    const unitStatsMap = {};
    for (const u of units) {
      unitStatsMap[u.id] = {
        unit_id: u.id,
        unit_name: u.name,
        manager_barber_id: u.manager_barber_id,
        manager_name: u.manager_name || 'Sem gerente definido',
        manager_bonus_pct: Number(u.manager_bonus_pct || 0),
        appointments_count: 0,
        gross_service_cents: 0,
        extra_income_cents: 0,
        expenses_cents: 0,
        barber_commissions_cents: 0,
        manager_bonus_cents: 0,
        net_profit_cents: 0
      };
    }

    let totalServiceRevenueCents = 0;
    let totalBarberCommissionsCents = 0;

    for (const a of completedAppointments) {
      const priceCents = toCents(a.price);
      const commCents = a.commission_amount !== undefined && a.commission_amount !== null
        ? toCents(a.commission_amount)
        : calcCommissionCents(priceCents, a.commission_pct);

      totalServiceRevenueCents += priceCents;
      totalBarberCommissionsCents += commCents;

      if (a.unit_id && unitStatsMap[a.unit_id]) {
        unitStatsMap[a.unit_id].appointments_count += 1;
        unitStatsMap[a.unit_id].gross_service_cents += priceCents;
        unitStatsMap[a.unit_id].barber_commissions_cents += commCents;
      }
    }

    let extraIncomeCents = 0;
    let totalExpensesCents = 0;
    for (const f of financialEntries) {
      const amtCents = toCents(f.amount);
      if (f.entry_type === 'income') {
        extraIncomeCents += amtCents;
        if (f.unit_id && unitStatsMap[f.unit_id]) unitStatsMap[f.unit_id].extra_income_cents += amtCents;
      } else {
        totalExpensesCents += amtCents;
        if (f.unit_id && unitStatsMap[f.unit_id]) unitStatsMap[f.unit_id].expenses_cents += amtCents;
      }
    }

    const totalManagerBonusesCents = 0;
    const unitStatsFormatted = [];
    for (const uId of Object.keys(unitStatsMap)) {
      const us = unitStatsMap[uId];
      us.manager_bonus_cents = 0;
      us.net_profit_cents = us.gross_service_cents + us.extra_income_cents - us.barber_commissions_cents - us.expenses_cents;

      unitStatsFormatted.push({
        unit_id: us.unit_id,
        unit_name: us.unit_name,
        manager_barber_id: null,
        manager_name: '',
        manager_bonus_pct: 0,
        appointments_count: us.appointments_count,
        gross_service_revenue: fromCents(us.gross_service_cents),
        extra_income: fromCents(us.extra_income_cents),
        expenses: fromCents(us.expenses_cents),
        barber_commissions: fromCents(us.barber_commissions_cents),
        manager_bonus_amount: 0,
        net_profit: fromCents(us.net_profit_cents)
      });
    }

    // Comissões Individuais por Barbeiro (em centavos)
    const barberStatsMap = {};
    for (const b of barbers) {
      barberStatsMap[b.id] = {
        barber_id: b.id,
        full_name: b.full_name,
        short_name: b.short_name,
        unit_name: b.unit_name || 'Todas as Unidades',
        is_manager: false,
        managed_units: [],
        commission_pct: Number(b.commission_pct || 50),
        appointments_count: 0,
        gross_produced_cents: 0,
        service_commission_cents: 0,
        manager_bonus_cents: 0
      };
    }

    for (const a of completedAppointments) {
      if (a.barber_id && barberStatsMap[a.barber_id]) {
        const bs = barberStatsMap[a.barber_id];
        const priceCents = toCents(a.price);
        const commCents = a.commission_amount !== undefined && a.commission_amount !== null
          ? toCents(a.commission_amount)
          : calcCommissionCents(priceCents, a.commission_pct);
        bs.appointments_count += 1;
        bs.gross_produced_cents += priceCents;
        bs.service_commission_cents += commCents;
      }
    }

    const barberStatsFormatted = Object.values(barberStatsMap).map((bs) => ({
      barber_id: bs.barber_id,
      full_name: bs.full_name,
      short_name: bs.short_name,
      unit_name: bs.unit_name,
      is_manager: false,
      managed_units: [],
      commission_pct: bs.commission_pct,
      appointments_count: bs.appointments_count,
      gross_produced: fromCents(bs.gross_produced_cents),
      service_commission: fromCents(bs.service_commission_cents),
      manager_bonus: 0,
      total_payout: fromCents(bs.service_commission_cents)
    }));

    // Breakdown por Serviço e Forma de Pagamento (somente concluídos)
    const serviceBreakdown = {};
    const paymentBreakdown = {};
    for (const a of completedAppointments) {
      const priceCents = toCents(a.price);
      const sName = a.service_name || 'Outros';
      if (!serviceBreakdown[sName]) serviceBreakdown[sName] = { service_name: sName, count: 0, revenue_cents: 0 };
      serviceBreakdown[sName].count += 1;
      serviceBreakdown[sName].revenue_cents += priceCents;

      const pMethod = a.payment_method || 'PIX';
      if (!paymentBreakdown[pMethod]) paymentBreakdown[pMethod] = { payment_method: pMethod, count: 0, revenue_cents: 0 };
      paymentBreakdown[pMethod].count += 1;
      paymentBreakdown[pMethod].revenue_cents += priceCents;
    }

    const grossTotalCents = totalServiceRevenueCents + extraIncomeCents;
    const netProfitCents = grossTotalCents - totalBarberCommissionsCents - totalExpensesCents;

    res.json({
      summary: {
        appointments_count: completedAppointments.length,
        total_scheduled_count: appointments.filter((a) => a.status !== 'cancelled').length,
        service_revenue: fromCents(totalServiceRevenueCents),
        extra_income: fromCents(extraIncomeCents),
        gross_total: fromCents(grossTotalCents),
        barber_commissions: fromCents(totalBarberCommissionsCents),
        manager_bonuses: fromCents(totalManagerBonusesCents),
        expenses: fromCents(totalExpensesCents),
        net_profit: fromCents(netProfitCents)
      },
      unitStats: unitStatsFormatted,
      barberStats: barberStatsFormatted,
      serviceBreakdown: Object.values(serviceBreakdown)
        .map((s) => ({ service_name: s.service_name, count: s.count, revenue: fromCents(s.revenue_cents) }))
        .sort((a, b) => b.revenue - a.revenue),
      paymentBreakdown: Object.values(paymentBreakdown)
        .map((p) => ({ payment_method: p.payment_method, count: p.count, revenue: fromCents(p.revenue_cents) }))
        .sort((a, b) => b.revenue - a.revenue),
      appointments,
      financialEntries
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  initDB()
    .then(() => {
      app.listen(PORT, () => {
        console.log(`Servidor Studio Barbearia rodando em http://localhost:${PORT}`);
      });
    })
    .catch((err) => {
      console.error('Erro ao iniciar servidor:', err);
    });
}

app.initDB = initDB;
module.exports = app;
