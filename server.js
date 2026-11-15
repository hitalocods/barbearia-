require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const multer = require('multer');
const { Pool } = require('pg');
const { put } = require('@vercel/blob');

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname)));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

let dbInitialized = false;

async function initDB() {
  if (dbInitialized) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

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

    // Seed Units if empty
    const unitsCount = await client.query('SELECT COUNT(*)::int AS cnt FROM units');
    if (unitsCount.rows[0].cnt === 0) {
      await client.query(`
        INSERT INTO units (name, neighborhood, address, rating, status_label, features, image_url, manager_bonus_pct, sort_order)
        VALUES
          ('Unidade Saci', 'Saci', 'Av. Principal do Saci · Cafeteria espresso, ambiente climatizado e estacionamento próprio.', '★ 4.9', 'Aberta agora', '["Café Espresso", "Ar-condicionado", "6 Barbeiros"]'::jsonb, 'assets/barbers/unit-saci.jpg', 5.00, 1),
          ('Unidade Promorar', 'Promorar', 'Av. Principal do Promorar · Lounge em couro e madeira, barba terapia com toalha quente e bar.', '★ 5.0', 'Aberta agora', '["Lounge VIP", "Toalha Quente", "6 Barbeiros"]'::jsonb, 'assets/barbers/unit-promorar.jpg', 5.00, 2)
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
          ('Matheus', 'Matheus Oliveira', 'MATHEUS', 'Especialista em Degradê', '★ 4.9', 'Especialista em degradê navalhado, cortes modernos e acabamento preciso na lâmina.', 'assets/barbers/barber-1.png', $1, TRUE, 50.00, '(86) 99911-1001', 1),
          ('Lucas', 'Lucas Santos', 'LUCAS', 'Afro & Taper Fade', '★ 5.0', 'Referência em cortes afro, taper fade americano, nudred e alinhamento de contorno.', 'assets/barbers/barber-2.png', $2, TRUE, 50.00, '(86) 99911-1002', 2),
          ('Henrique', 'Henrique Costa', 'HENRIQUE', 'Barba Terapia & Tesoura', '★ 5.0', 'Mestre em barba terapia com toalha quente, cortes clássicos na tesoura e visagismo.', 'assets/barbers/barber-3.png', $1, FALSE, 50.00, '(86) 99911-1003', 3),
          ('Kaio', 'Kaio Mendes', 'KAIO', 'Platinado & Fade', '★ 4.9', 'Especialista em platinado global, crop texturizado, mid fade e pigmentação natural.', 'assets/barbers/barber-4.png', $2, FALSE, 50.00, '(86) 99911-1004', 4),
          ('Rafael', 'Rafael Almeida', 'RAFAEL', 'Corte Social & Tesoura', '★ 4.9', 'Especialista em cabelos médios, degradê suave, modelagem de barba e cortes executivos.', 'assets/barbers/barber-5.png', $1, FALSE, 45.00, '(86) 99911-1005', 5),
          ('Gabriel', 'Gabriel Rocha', 'GABRIEL', 'Navalha & Low Fade', '★ 5.0', 'Precisão na navalha, low drop fade, sobrancelha alinhada e acabamento natural.', 'assets/barbers/barber-6.png', $2, FALSE, 45.00, '(86) 99911-1006', 6)
        RETURNING id, short_name;
      `, [uSaci, uPromorar]);

      if (uSaci && insertedBarbers.rows[0]) {
        await client.query('UPDATE units SET manager_barber_id = $1 WHERE id = $2', [insertedBarbers.rows[0].id, uSaci]);
      }
      if (uPromorar && insertedBarbers.rows[1]) {
        await client.query('UPDATE units SET manager_barber_id = $1 WHERE id = $2', [insertedBarbers.rows[1].id, uPromorar]);
      }
    }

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

    // Seed initial sample appointments & financial entries if sparse so dashboard is immediately rich
    const apptCount = await client.query('SELECT COUNT(*)::int AS cnt FROM appointments');
    if (apptCount.rows[0].cnt < 20) {
      const units = (await client.query('SELECT * FROM units ORDER BY id ASC')).rows;
      const barbers = (await client.query('SELECT * FROM barbers ORDER BY id ASC')).rows;
      const services = (await client.query('SELECT * FROM services ORDER BY id ASC')).rows;

      if (units.length && barbers.length && services.length) {
        await client.query('DELETE FROM appointments');
        await client.query('DELETE FROM financial_entries');

        const u1 = units[0];
        const u2 = units[1] || units[0];
        const b = (idx) => barbers[idx % barbers.length];
        const s = (idx) => services[idx % services.length];

        const sampleAppts = [
          // HOJE (offsetDays: 0) — Vários agendamentos em todos os barbeiros
          { u: u1, b: b(0), s: s(1),  client: 'Carlos Eduardo',   phone: '(86) 99812-3344', offsetDays: 0, time: '08:30', pay: 'PIX',            status: 'completed' },
          { u: u1, b: b(0), s: s(7),  client: 'Marcos Vinícius',  phone: '(86) 99711-2233', offsetDays: 0, time: '09:30', pay: 'PIX',            status: 'completed' },
          { u: u1, b: b(0), s: s(10), client: 'Rafael Cardoso',   phone: '(86) 99912-8877', offsetDays: 0, time: '11:00', pay: 'Cartão Crédito', status: 'confirmed' },
          { u: u1, b: b(0), s: s(6),  client: 'Diego Nascimento', phone: '(86) 98821-4455', offsetDays: 0, time: '15:30', pay: 'PIX',            status: 'confirmed' },
          { u: u1, b: b(0), s: s(0),  client: 'Thiago Martins',   phone: '(86) 99654-3210', offsetDays: 0, time: '18:30', pay: 'Dinheiro',       status: 'confirmed' },

          { u: u2, b: b(1), s: s(10), client: 'João Victor',      phone: '(86) 98877-6655', offsetDays: 0, time: '09:00', pay: 'PIX',            status: 'completed' },
          { u: u2, b: b(1), s: s(11), client: 'Leonardo Farias',  phone: '(86) 99145-7788', offsetDays: 0, time: '10:30', pay: 'Cartão Débito',  status: 'completed' },
          { u: u2, b: b(1), s: s(1),  client: 'Matheus Cunha',    phone: '(86) 99411-9090', offsetDays: 0, time: '15:00', pay: 'PIX',            status: 'confirmed' },
          { u: u2, b: b(1), s: s(13), client: 'Vitor Hugo',       phone: '(86) 98833-1212', offsetDays: 0, time: '16:30', pay: 'Cartão Crédito', status: 'confirmed' },

          { u: u1, b: b(2), s: s(2),  client: 'Pedro Henrique',   phone: '(86) 99944-1122', offsetDays: 0, time: '08:30', pay: 'Cartão Crédito', status: 'completed' },
          { u: u1, b: b(2), s: s(9),  client: 'Fábio Assunção',   phone: '(86) 99221-3344', offsetDays: 0, time: '10:00', pay: 'PIX',            status: 'completed' },
          { u: u1, b: b(2), s: s(7),  client: 'Kassio Rodrigues', phone: '(86) 99555-6677', offsetDays: 0, time: '15:30', pay: 'PIX',            status: 'confirmed' },
          { u: u1, b: b(2), s: s(0),  client: 'Rodrigo Faro',     phone: '(86) 99118-2299', offsetDays: 0, time: '17:00', pay: 'Dinheiro',       status: 'confirmed' },

          { u: u2, b: b(3), s: s(12), client: 'Bruno Alves',      phone: '(86) 99123-4567', offsetDays: 0, time: '09:30', pay: 'PIX',            status: 'completed' },
          { u: u2, b: b(3), s: s(8),  client: 'Daniel Alves',     phone: '(86) 99332-4411', offsetDays: 0, time: '11:30', pay: 'PIX',            status: 'confirmed' },
          { u: u2, b: b(3), s: s(10), client: 'Igor Guimarães',   phone: '(86) 98899-0011', offsetDays: 0, time: '16:00', pay: 'Cartão Crédito', status: 'confirmed' },
          { u: u2, b: b(3), s: s(1),  client: 'Samuel Rosa',      phone: '(86) 99777-8899', offsetDays: 0, time: '19:00', pay: 'PIX',            status: 'confirmed' },

          { u: u1, b: b(4), s: s(0),  client: 'Felipe Lima',      phone: '(86) 99234-5678', offsetDays: 0, time: '09:00', pay: 'PIX',            status: 'completed' },
          { u: u1, b: b(4), s: s(6),  client: 'Renato Augusto',   phone: '(86) 99661-5544', offsetDays: 0, time: '11:00', pay: 'Dinheiro',       status: 'confirmed' },
          { u: u1, b: b(4), s: s(9),  client: 'Alexandre Pires',  phone: '(86) 99312-9988', offsetDays: 0, time: '16:30', pay: 'PIX',            status: 'confirmed' },

          { u: u2, b: b(5), s: s(11), client: 'Gustavo Mendes',   phone: '(86) 99345-6789', offsetDays: 0, time: '10:00', pay: 'Cartão Débito',  status: 'completed' },
          { u: u2, b: b(5), s: s(1),  client: 'Caio Castro',      phone: '(86) 98811-2233', offsetDays: 0, time: '15:00', pay: 'PIX',            status: 'confirmed' },
          { u: u2, b: b(5), s: s(7),  client: 'Murilo Benício',   phone: '(86) 99443-2112', offsetDays: 0, time: '18:30', pay: 'PIX',            status: 'confirmed' },

          // ONTEM (offsetDays: -1)
          { u: u1, b: b(0), s: s(7),  client: 'André Soares',     phone: '(86) 99456-7890', offsetDays: -1, time: '09:00', pay: 'PIX',            status: 'completed' },
          { u: u1, b: b(0), s: s(9),  client: 'Breno Lopes',      phone: '(86) 99122-3344', offsetDays: -1, time: '10:30', pay: 'Cartão Crédito', status: 'completed' },
          { u: u2, b: b(1), s: s(12), client: 'César Menotti',    phone: '(86) 99881-9900', offsetDays: -1, time: '11:00', pay: 'PIX',            status: 'completed' },
          { u: u1, b: b(2), s: s(10), client: 'Davi Lucca',       phone: '(86) 99765-4321', offsetDays: -1, time: '15:30', pay: 'Dinheiro',       status: 'completed' },
          { u: u2, b: b(3), s: s(13), client: 'Enzo Gabriel',     phone: '(86) 99611-2233', offsetDays: -1, time: '16:30', pay: 'PIX',            status: 'completed' },
          { u: u1, b: b(4), s: s(1),  client: 'Fernando Torres',  phone: '(86) 99543-2109', offsetDays: -1, time: '17:00', pay: 'Cartão Débito',  status: 'completed' },
          { u: u2, b: b(5), s: s(7),  client: 'Guilherme Arana',  phone: '(86) 99432-1098', offsetDays: -1, time: '19:00', pay: 'PIX',            status: 'completed' },

          // ANTEONTEM E DIAS ANTERIORES DO MÊS (offsetDays: -2 a -6)
          { u: u1, b: b(0), s: s(11), client: 'Heitor Villa',     phone: '(86) 99321-0987', offsetDays: -2, time: '09:30', pay: 'PIX',            status: 'completed' },
          { u: u2, b: b(1), s: s(7),  client: 'Ícaro Silva',      phone: '(86) 99210-9876', offsetDays: -2, time: '14:30', pay: 'Cartão Crédito', status: 'completed' },
          { u: u1, b: b(2), s: s(9),  client: 'Júlio Cocielo',    phone: '(86) 99109-8765', offsetDays: -2, time: '16:00', pay: 'PIX',            status: 'completed' },
          { u: u2, b: b(3), s: s(1),  client: 'Kleber Toledo',    phone: '(86) 98998-7654', offsetDays: -3, time: '10:00', pay: 'Dinheiro',       status: 'completed' },
          { u: u1, b: b(4), s: s(12), client: 'Luan Santana',     phone: '(86) 98887-6543', offsetDays: -3, time: '15:00', pay: 'PIX',            status: 'completed' },
          { u: u2, b: b(5), s: s(10), client: 'Marcelo D2',       phone: '(86) 98776-5432', offsetDays: -4, time: '11:30', pay: 'Cartão Débito',  status: 'completed' },
          { u: u1, b: b(0), s: s(7),  client: 'Nicolas Prattes',  phone: '(86) 98665-4321', offsetDays: -5, time: '16:30', pay: 'PIX',            status: 'completed' },
          { u: u2, b: b(1), s: s(13), client: 'Otávio Mesquita',  phone: '(86) 98554-3210', offsetDays: -6, time: '18:30', pay: 'Cartão Crédito', status: 'completed' },

          // AMANHÃ E PRÓXIMOS DIAS (offsetDays: +1 a +3)
          { u: u1, b: b(0), s: s(7),  client: 'Paulo André',      phone: '(86) 98443-2109', offsetDays: 1, time: '09:00', pay: 'PIX',            status: 'confirmed' },
          { u: u2, b: b(1), s: s(10), client: 'Rafael Portugal',  phone: '(86) 98332-1098', offsetDays: 1, time: '10:00', pay: 'PIX',            status: 'confirmed' },
          { u: u1, b: b(2), s: s(9),  client: 'Sérgio Malheiros', phone: '(86) 98221-0987', offsetDays: 1, time: '15:30', pay: 'Cartão Crédito', status: 'confirmed' },
          { u: u2, b: b(3), s: s(11), client: 'Túlio Maravilha',  phone: '(86) 98110-9876', offsetDays: 1, time: '16:30', pay: 'PIX',            status: 'confirmed' },
          { u: u1, b: b(4), s: s(1),  client: 'Uriel Oliveira',   phone: '(86) 99988-7766', offsetDays: 2, time: '10:30', pay: 'Dinheiro',       status: 'confirmed' },
          { u: u2, b: b(5), s: s(7),  client: 'Wagner Moura',     phone: '(86) 99877-6655', offsetDays: 2, time: '16:00', pay: 'PIX',            status: 'confirmed' },
          { u: u1, b: b(0), s: s(12), client: 'Yuri Alberto',     phone: '(86) 99766-5544', offsetDays: 3, time: '11:00', pay: 'PIX',            status: 'confirmed' }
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
          `, [
            item.u.id, item.u.name, item.b.id, item.b.full_name, item.s.id, item.s.name,
            item.client, item.phone, String(item.offsetDays), item.time, item.s.duration_min,
            price, commPct, commAmt, item.pay, item.status
          ]);
        }

        // Lançamentos financeiros extras completos (Receitas de Produtos/Bebidas e Despesas Operacionais)
        await client.query(`
          INSERT INTO financial_entries (unit_id, barber_id, entry_type, category, description, amount, payment_method, entry_date)
          VALUES
            ($1, $3, 'income',  'Venda de Produtos', 'Kit 3 Pomadas Modeladoras Matte + Óleo para Barba', 135.00, 'PIX', CURRENT_DATE),
            ($2, $4, 'income',  'Bar & Cafeteria',   'Consumo Lounge VIP (Cervejas Artesanais e Energéticos)', 95.00, 'Cartão Crédito', CURRENT_DATE),
            ($1, NULL, 'income', 'Venda de Produtos', '2 Shampoos Mentolados Antiqueda + Minoxidil', 160.00, 'PIX', CURRENT_DATE - INTERVAL '1 day'),
            ($2, NULL, 'income', 'Venda de Produtos', 'Pomada Efeito Teia + Pente de Madeira Anti-frizz', 65.00, 'Dinheiro', CURRENT_DATE - INTERVAL '2 days'),
            ($1, NULL, 'expense', 'Insumos',          'Compra de lâminas Feather, golas higiênicas, álcool 70% e pós-barba', 185.00, 'PIX', CURRENT_DATE),
            ($2, NULL, 'expense', 'Energia / Água',   'Conta Equatorial Energia — Climatização Unidade Promorar', 340.00, 'Boleto', CURRENT_DATE - INTERVAL '1 day'),
            ($1, NULL, 'expense', 'Internet / TV',    'Fibra Óptica 1Gbps + Assinatura Premiere/ESPN nas Unidades', 149.90, 'PIX', CURRENT_DATE - INTERVAL '2 days'),
            ($2, NULL, 'expense', 'Manutenção',       'Higienização dos ar-condicionados e afiação de tesouras', 210.00, 'PIX', CURRENT_DATE - INTERVAL '3 days'),
            ($1, NULL, 'expense', 'Marketing',        'Impulsionamento Instagram Ads — Campanha Novembro', 150.00, 'Cartão Crédito', CURRENT_DATE - INTERVAL '4 days'),
            ($1, NULL, 'expense', 'Cafeteria',        'Grãos de Café Espresso Gourmet, copos térmicos e água com gás', 115.00, 'PIX', CURRENT_DATE - INTERVAL '5 days')
        `, [u1.id, u2.id, b(0).id, b(1).id]);
      }
    }

    await client.query('COMMIT');
    dbInitialized = true;
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Database initialization error:', err);
    throw err;
  } finally {
    client.release();
  }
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

// =========================================================================
// UPLOAD DE IMAGEM PARA VERCEL BLOB
// =========================================================================
app.post('/api/upload', upload.single('file'), async (req, res) => {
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
// ENDPOINTS PÚBLICOS (USADOS PELO INDEX.HTML DO CLIENTE)
// =========================================================================
app.get('/api/public/bootstrap', async (req, res) => {
  try {
    const units = await pool.query(`
      SELECT u.*, b.full_name AS manager_name
      FROM units u
      LEFT JOIN barbers b ON u.manager_barber_id = b.id
      WHERE u.active = TRUE
      ORDER BY u.sort_order ASC, u.id ASC
    `);
    const barbers = await pool.query(`
      SELECT b.*, u.name AS unit_name
      FROM barbers b
      LEFT JOIN units u ON b.unit_id = u.id
      WHERE b.active = TRUE
      ORDER BY b.sort_order ASC, b.id ASC
    `);
    const services = await pool.query(`
      SELECT * FROM services
      WHERE active = TRUE
      ORDER BY sort_order ASC, id ASC
    `);
    const timeSlots = await pool.query(`
      SELECT * FROM time_slots
      WHERE active = TRUE
      ORDER BY sort_order ASC, slot_time ASC
    `);

    res.json({
      units: units.rows,
      barbers: barbers.rows,
      services: services.rows,
      timeSlots: timeSlots.rows
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/public/occupied-slots', async (req, res) => {
  try {
    const { date, barber_id } = req.query;
    if (!date) return res.json({ occupied: [] });

    const params = [date];
    let query = `
      SELECT appointment_time
      FROM appointments
      WHERE appointment_date = $1
        AND status != 'cancelled'
    `;
    if (barber_id) {
      params.push(barber_id);
      query += ` AND barber_id = $2`;
    }
    const result = await pool.query(query, params);
    res.json({ occupied: result.rows.map((r) => r.appointment_time) });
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
      RETURNING *
    `, [
      unit_id || null, unit_name || 'Unidade Saci',
      barber_id || null, barber_name || 'Barbeiro',
      service_id || null, service_name || 'CORTE',
      client_name || 'Cliente Online', client_phone || '',
      appointment_date, appointment_time,
      duration_min, price, commission_pct, commission_amount,
      payment_method || 'PIX', notes || ''
    ]);

    res.json({ appointment: inserted.rows[0] });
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

app.post('/api/admin/barbers', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { short_name, full_name, bg_word, rank, rating, bio, image_url, unit_id, is_manager, commission_pct, phone, active } = req.body;
    const computedShort = short_name || full_name.split(' ')[0];
    const computedBg = (bg_word || computedShort).toUpperCase();

    const result = await client.query(`
      INSERT INTO barbers
        (short_name, full_name, bg_word, rank, rating, bio, image_url, unit_id, is_manager, commission_pct, phone, active)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      RETURNING *
    `, [
      computedShort, full_name, computedBg, rank || 'Barbeiro Especialista', rating || '★ 5.0',
      bio || '', image_url || 'assets/barbers/barber-1.png', unit_id || null,
      Boolean(is_manager), Number(commission_pct ?? 50), phone || '', active !== false
    ]);

    if (is_manager && unit_id) {
      await client.query('UPDATE units SET manager_barber_id = $1 WHERE id = $2', [result.rows[0].id, unit_id]);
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

app.put('/api/admin/barbers/:id', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { id } = req.params;
    const { short_name, full_name, bg_word, rank, rating, bio, image_url, unit_id, is_manager, commission_pct, phone, active } = req.body;
    const computedShort = short_name || full_name.split(' ')[0];
    const computedBg = (bg_word || computedShort).toUpperCase();

    const result = await client.query(`
      UPDATE barbers
      SET short_name = $1, full_name = $2, bg_word = $3, rank = $4, rating = $5,
          bio = $6, image_url = $7, unit_id = $8, is_manager = $9,
          commission_pct = $10, phone = $11, active = $12
      WHERE id = $13
      RETURNING *
    `, [
      computedShort, full_name, computedBg, rank, rating || '★ 5.0',
      bio || '', image_url, unit_id || null, Boolean(is_manager),
      Number(commission_pct ?? 50), phone || '', active !== false, id
    ]);

    if (is_manager && unit_id) {
      await client.query('UPDATE units SET manager_barber_id = $1 WHERE id = $2', [id, unit_id]);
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
      Number(duration_min || 30), p, cPct, cAmt,
      payment_method || 'PIX', status || 'confirmed', notes || ''
    ]);
    res.json(result.rows[0]);
  } catch (err) {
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

    const p = Number(price || 0);
    const cPct = Number(commission_pct ?? 50);
    const cAmt = Number(((p * cPct) / 100).toFixed(2));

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
      appointment_date, appointment_time, Number(duration_min || 30),
      p, cPct, cAmt, payment_method || 'PIX', status || 'confirmed', notes || '', id
    ]);
    res.json(result.rows[0]);
  } catch (err) {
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
// LANÇAMENTOS FINANCEIROS EXTRAS (RECEITAS AVULSAS E DESPESAS)
// =========================================================================
app.get('/api/admin/financial-entries', async (req, res) => {
  try {
    const { start_date, end_date, unit_id } = req.query;
    const params = [];
    const where = [];
    if (start_date) {
      params.push(start_date);
      where.push(`f.entry_date >= $${params.length}`);
    }
    if (end_date) {
      params.push(end_date);
      where.push(`f.entry_date <= $${params.length}`);
    }
    if (unit_id && unit_id !== 'all') {
      params.push(unit_id);
      where.push(`f.unit_id = $${params.length}`);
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

// =========================================================================
// RELATÓRIO COMPLETO & FINANCEIRO (POR DIA, SEMANA, MÊS, ANO + COMISSÕES + GERENTES)
// =========================================================================
app.get('/api/admin/reports', async (req, res) => {
  try {
    const { start_date, end_date, unit_id, barber_id } = req.query;
    const params = [];
    const apptWhere = [`a.status != 'cancelled'`];
    const finWhere = [];

    if (start_date) {
      params.push(start_date);
      apptWhere.push(`a.appointment_date >= $${params.length}`);
      finWhere.push(`f.entry_date >= $${params.length}`);
    }
    if (end_date) {
      params.push(end_date);
      apptWhere.push(`a.appointment_date <= $${params.length}`);
      finWhere.push(`f.entry_date <= $${params.length}`);
    }
    if (unit_id && unit_id !== 'all') {
      params.push(unit_id);
      apptWhere.push(`a.unit_id = $${params.length}`);
      finWhere.push(`f.unit_id = $${params.length}`);
    }

    const finParams = [...params];
    if (barber_id && barber_id !== 'all') {
      params.push(barber_id);
      apptWhere.push(`a.barber_id = $${params.length}`);
    }

    const appointmentsRes = await pool.query(`
      SELECT a.*, TO_CHAR(a.appointment_date, 'YYYY-MM-DD') AS date_iso
      FROM appointments a
      WHERE ${apptWhere.join(' AND ')}
      ORDER BY a.appointment_date DESC, a.appointment_time DESC
    `, params);

    const finWhereSql = finWhere.length ? `WHERE ${finWhere.join(' AND ')}` : '';
    const finRes = await pool.query(`
      SELECT f.*, TO_CHAR(f.entry_date, 'YYYY-MM-DD') AS date_iso, u.name AS unit_name
      FROM financial_entries f
      LEFT JOIN units u ON f.unit_id = u.id
      ${finWhereSql}
      ORDER BY f.entry_date DESC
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
    const financialEntries = finRes.rows;
    const units = unitsRes.rows;
    const barbers = barbersRes.rows;

    // Calculate unit revenue first (needed for manager bonus calculation)
    const unitStatsMap = {};
    for (const u of units) {
      unitStatsMap[u.id] = {
        unit_id: u.id,
        unit_name: u.name,
        manager_barber_id: u.manager_barber_id,
        manager_name: u.manager_name || 'Sem gerente definido',
        manager_bonus_pct: Number(u.manager_bonus_pct || 0),
        appointments_count: 0,
        gross_service_revenue: 0,
        extra_income: 0,
        expenses: 0,
        barber_commissions: 0,
        manager_bonus_amount: 0,
        net_profit: 0
      };
    }

    let totalServiceRevenue = 0;
    let totalBarberCommissions = 0;

    for (const a of appointments) {
      const price = Number(a.price || 0);
      const comm = Number(a.commission_amount || 0);
      totalServiceRevenue += price;
      totalBarberCommissions += comm;

      if (a.unit_id && unitStatsMap[a.unit_id]) {
        unitStatsMap[a.unit_id].appointments_count += 1;
        unitStatsMap[a.unit_id].gross_service_revenue += price;
        unitStatsMap[a.unit_id].barber_commissions += comm;
      }
    }

    let extraIncome = 0;
    let totalExpenses = 0;
    for (const f of financialEntries) {
      const amt = Number(f.amount || 0);
      if (f.entry_type === 'income') {
        extraIncome += amt;
        if (f.unit_id && unitStatsMap[f.unit_id]) unitStatsMap[f.unit_id].extra_income += amt;
      } else {
        totalExpenses += amt;
        if (f.unit_id && unitStatsMap[f.unit_id]) unitStatsMap[f.unit_id].expenses += amt;
      }
    }

    // Calculate manager bonus per unit
    let totalManagerBonuses = 0;
    for (const uId of Object.keys(unitStatsMap)) {
      const us = unitStatsMap[uId];
      if (us.manager_barber_id && us.manager_bonus_pct > 0) {
        us.manager_bonus_amount = Number(((us.gross_service_revenue * us.manager_bonus_pct) / 100).toFixed(2));
        totalManagerBonuses += us.manager_bonus_amount;
      }
      us.net_profit = Number(
        (us.gross_service_revenue + us.extra_income - us.barber_commissions - us.manager_bonus_amount - us.expenses).toFixed(2)
      );
    }

    // Calculate Barber Commissions + Manager Bonus per Barber
    const barberStatsMap = {};
    for (const b of barbers) {
      const managedUnits = units.filter((u) => u.manager_barber_id === b.id);
      const managerBonus = managedUnits.reduce((acc, u) => {
        const us = unitStatsMap[u.id];
        return acc + (us ? us.manager_bonus_amount : 0);
      }, 0);

      barberStatsMap[b.id] = {
        barber_id: b.id,
        full_name: b.full_name,
        short_name: b.short_name,
        unit_name: b.unit_name || 'Todas as Unidades',
        is_manager: b.is_manager || managedUnits.length > 0,
        managed_units: managedUnits.map((u) => u.name),
        commission_pct: Number(b.commission_pct || 50),
        appointments_count: 0,
        gross_produced: 0,
        service_commission: 0,
        manager_bonus: Number(managerBonus.toFixed(2)),
        total_payout: Number(managerBonus.toFixed(2))
      };
    }

    for (const a of appointments) {
      if (a.barber_id && barberStatsMap[a.barber_id]) {
        const bs = barberStatsMap[a.barber_id];
        const price = Number(a.price || 0);
        const comm = Number(a.commission_amount || 0);
        bs.appointments_count += 1;
        bs.gross_produced = Number((bs.gross_produced + price).toFixed(2));
        bs.service_commission = Number((bs.service_commission + comm).toFixed(2));
        bs.total_payout = Number((bs.service_commission + bs.manager_bonus).toFixed(2));
      }
    }

    // Breakdown by Service & Payment Method
    const serviceBreakdown = {};
    const paymentBreakdown = {};
    for (const a of appointments) {
      const sName = a.service_name || 'Outros';
      if (!serviceBreakdown[sName]) serviceBreakdown[sName] = { service_name: sName, count: 0, revenue: 0 };
      serviceBreakdown[sName].count += 1;
      serviceBreakdown[sName].revenue = Number((serviceBreakdown[sName].revenue + Number(a.price || 0)).toFixed(2));

      const pMethod = a.payment_method || 'PIX';
      if (!paymentBreakdown[pMethod]) paymentBreakdown[pMethod] = { payment_method: pMethod, count: 0, revenue: 0 };
      paymentBreakdown[pMethod].count += 1;
      paymentBreakdown[pMethod].revenue = Number((paymentBreakdown[pMethod].revenue + Number(a.price || 0)).toFixed(2));
    }

    const grossTotal = Number((totalServiceRevenue + extraIncome).toFixed(2));
    const netProfit = Number((grossTotal - totalBarberCommissions - totalManagerBonuses - totalExpenses).toFixed(2));

    res.json({
      summary: {
        appointments_count: appointments.length,
        service_revenue: Number(totalServiceRevenue.toFixed(2)),
        extra_income: Number(extraIncome.toFixed(2)),
        gross_total: grossTotal,
        barber_commissions: Number(totalBarberCommissions.toFixed(2)),
        manager_bonuses: Number(totalManagerBonuses.toFixed(2)),
        expenses: Number(totalExpenses.toFixed(2)),
        net_profit: netProfit
      },
      unitStats: Object.values(unitStatsMap),
      barberStats: Object.values(barberStatsMap),
      serviceBreakdown: Object.values(serviceBreakdown).sort((a, b) => b.revenue - a.revenue),
      paymentBreakdown: Object.values(paymentBreakdown).sort((a, b) => b.revenue - a.revenue),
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

module.exports = app;
